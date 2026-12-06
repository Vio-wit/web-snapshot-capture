# -*- coding: utf-8 -*-
"""抖音视频下载辅助脚本（开发用）

思路：抖音播放器用的是 MSE，<video> 的 src 是 blob:，拿不到真实地址。
所以用 CDP 打开真实 Edge，让页面自己去拿流，然后
  1) 从 performance 资源里筛出真实取流地址（douyinvod / video/tos / .mp4）；
  2) 从 CDP 取当前 Cookie，带着 Cookie + Referer 直接 GET 完整文件；
  3) 校验文件头（ftyp）与体积，落到指定目录。

用法：
    python tools/douyin_video.py <video_id 或分享链接> [更多 id ...] --out 输出目录

注意：仅用于个人备份自己有权保存的内容，请遵守站点条款与著作权规定。
"""
import argparse
import asyncio
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

import websockets

EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0")

VIDEO_RE = re.compile(r"\.mp4(?=$|[?#])|video/tos|douyinvod|bytevc\d", re.I)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def wait_devtools(port, timeout=40):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.4)
    return False


def list_targets(port):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=5) as r:
        return json.load(r)


async def cdp(ws_url, calls):
    """依次执行 [(method, params)]，返回最后一条结果。"""
    async with websockets.connect(ws_url, max_size=32 * 1024 * 1024) as ws:
        out = None
        for i, (method, params) in enumerate(calls, 1):
            await ws.send(json.dumps({"id": i, "method": method, "params": params}))
            while True:
                raw = await asyncio.wait_for(ws.recv(), timeout=60)
                data = json.loads(raw)
                if data.get("id") == i:
                    if "error" in data:
                        raise RuntimeError(f"CDP {method} 失败: {data['error']}")
                    out = data.get("result")
                    break
        return out


def video_id_of(raw):
    raw = raw.strip()
    m = re.search(r"modal_id=(\d+)", raw)
    if m:
        return m.group(1)
    m = re.search(r"/video/(\d+)", raw)
    if m:
        return m.group(1)
    if re.fullmatch(r"\d{8,}", raw):
        return raw
    raise SystemExit(f"看不懂的输入：{raw}")


def pick_urls(entries):
    """从 performance 资源里挑候选地址，按去掉 range 参数后的 key 去重。"""
    best = {}
    for e in entries:
        name = e.get("name") or ""
        if not name.startswith("http"):
            continue
        if not VIDEO_RE.search(name):
            continue
        size = e.get("transferSize") or e.get("decodedBodySize") or 0
        if size < 20000:
            continue
        key = re.sub(r"([?&])(range|br_range|start|end)=[^&]*", r"\1", name).rstrip("?&")
        cur = best.get(key)
        if not cur or size > cur["size"]:
            best[key] = {"url": name, "size": size}
    return sorted(best.values(), key=lambda x: -x["size"])


def fetch(url, referer, cookies, out_path, max_bytes=400 * 1024 * 1024):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Referer": referer,
        "Accept": "*/*",
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Cookie": cookies,
        "Range": "bytes=0-",
    })
    tmp = out_path + ".part"
    total = 0
    with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as f:
        if r.status not in (200, 206):
            raise RuntimeError(f"HTTP {r.status}")
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise RuntimeError("超过 400MB，已中止")
            f.write(chunk)
    if total < 50000:
        os.remove(tmp)
        raise RuntimeError(f"文件太小（{total} 字节），可能是权限或防盗链拦截")
    with open(tmp, "rb") as f:
        head = f.read(16)
    if b"ftyp" not in head:
        os.remove(tmp)
        raise RuntimeError("不是有效的 mp4（缺 ftyp 头）")
    os.replace(tmp, out_path)
    return total


def grab(vid, out_dir, keep_open=False):
    profile = tempfile.mkdtemp(prefix="edge-dy-")
    port = free_port()
    url = f"https://www.douyin.com/video/{vid}"
    proc = subprocess.Popen([
        EDGE, f"--user-data-dir={profile}", f"--remote-debugging-port={port}",
        "--no-first-run", "--no-default-browser-check", "--disable-sync",
        "--disable-features=msImplicitSignin,msEdgeSyncPromo",
        "--mute-audio", "--window-size=1280,900", url,
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    try:
        if not wait_devtools(port):
            raise RuntimeError("DevTools 没起来")
        page = None
        for _ in range(40):
            for t in list_targets(port):
                if t.get("type") == "page" and "douyin.com" in (t.get("url") or ""):
                    page = t
                    break
            if page:
                break
            time.sleep(0.5)
        if not page:
            raise RuntimeError("没找到抖音页面")

        # 等页面把视频流拉起来
        deadline = time.time() + 60
        entries, cookies = [], ""
        while time.time() < deadline:
            time.sleep(3)
            res = asyncio.run(cdp(page["webSocketDebuggerUrl"], [
                ("Runtime.enable", {}),
                ("Runtime.evaluate", {
                    "expression": "JSON.stringify(performance.getEntriesByType('resource').map(e=>({name:e.name,transferSize:e.transferSize,decodedBodySize:e.decodedBodySize,initiatorType:e.initiatorType})))",
                    "returnByValue": True,
                }),
            ]))
            raw = res["result"].get("value") or "[]"
            entries = json.loads(raw)
            cands = pick_urls(entries)
            if cands:
                break

        cookies_res = asyncio.run(cdp(page["webSocketDebuggerUrl"], [
            ("Network.enable", {}),
            ("Network.getCookies", {"urls": ["https://www.douyin.com"]}),
        ]))
        cookies = "; ".join(f"{c['name']}={c['value']}" for c in cookies_res.get("cookies", []))

        cands = pick_urls(entries)
        if not cands:
            raise RuntimeError("页面没有产出可下载的视频地址（可能需要登录或视频已下架）")

        os.makedirs(out_dir, exist_ok=True)
        last_err = None
        for c in cands[:4]:
            out = os.path.join(out_dir, f"{vid}.mp4")
            try:
                size = fetch(c["url"], url, cookies, out)
                print(f"OK  {vid}  {size/1048576:.2f} MB  {out}")
                return out
            except Exception as e:
                last_err = e
                print(f"    候选失败：{str(e)[:120]}")
        raise RuntimeError(f"所有候选地址都失败：{last_err}")
    finally:
        if not keep_open:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            shutil.rmtree(profile, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("items", nargs="+", help="视频 id / 分享链接")
    ap.add_argument("--out", default=os.path.join(os.path.dirname(os.path.dirname(
        os.path.abspath(__file__))), "快照", "douyin"))
    args = ap.parse_args()

    ok, bad = 0, 0
    for item in args.items:
        vid = video_id_of(item)
        print(f"→ 处理 {vid}")
        try:
            grab(vid, args.out)
            ok += 1
        except Exception as e:
            bad += 1
            print(f"FAIL {vid}: {e}")
    print(f"\n完成：{ok} 成功 / {bad} 失败")
    return 0 if bad == 0 else 1


if __name__ == "__main__":
    sys.exit(main())