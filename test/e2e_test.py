# -*- coding: utf-8 -*-
"""端到端验收（真实 Edge + 原始 CDP，不经过 Playwright 的下载拦截）

流程：
1. 用子进程启动 Edge，加载本扩展，打开本地测试站；
2. 通过 CDP 连接扩展的 service worker，直接调用 __snapshotStart()；
3. 检查下载目录里是否真的生成了「网页快照/站点_时间/index.html + images」；
4. 用离线方式打开快照，检查图片、正文、canvas、iframe 占位是否正常。

运行：python test/e2e_test.py
"""
import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.request
import http.server
import socketserver

import websockets
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, "test", "site")
ART = os.path.join(ROOT, "test", "artifacts")
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"

PASSED, FAILED = [], []


def check(name, ok, detail=""):
    (PASSED if ok else FAILED).append(name)
    print(("PASS " if ok else "FAIL ") + name + ((" | " + str(detail)) if detail else ""))


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def serve():
    handler = lambda *a, **kw: http.server.SimpleHTTPRequestHandler(*a, directory=SITE, **kw)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def wait_devtools(port, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.3)
    return False


def list_targets(port):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=3) as r:
        return json.load(r)


def find_sw(port, timeout=30):
    """Edge 自带的 Gemini 扩展也叫 background.js，必须靠 manifest 名字认领。"""
    end = time.time() + timeout
    while time.time() < end:
        cands = []
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=3) as r:
                cands = [t for t in json.load(r) if t.get("type") == "service_worker"]
        except Exception:
            cands = []
        for t in cands:
            try:
                name = asyncio.run(cdp_eval(t["webSocketDebuggerUrl"], "chrome.runtime.getManifest().name", 5000))
            except Exception:
                continue
            if name == "网页快照采集器":
                return t
        time.sleep(0.6)
    return None


async def cdp_eval(ws_url, expression, timeout_ms=180000):
    async with websockets.connect(ws_url, max_size=None, open_timeout=10) as ws:
        await ws.send(json.dumps({
            "id": 1,
            "method": "Runtime.evaluate",
            "params": {
                "expression": expression,
                "awaitPromise": True,
                "returnByValue": True,
                "timeout": timeout_ms,
            },
        }))
        while True:
            raw = await asyncio.wait_for(ws.recv(), timeout=timeout_ms / 1000 + 10)
            data = json.loads(raw)
            if data.get("id") == 1:
                if "error" in data:
                    raise RuntimeError("CDP error: " + json.dumps(data["error"], ensure_ascii=False))
                r = data["result"]
                if "exceptionDetails" in r:
                    raise RuntimeError("页面内抛错: " + json.dumps(r["exceptionDetails"], ensure_ascii=False)[:900])
                return r["result"].get("value")


def main():
    os.makedirs(ART, exist_ok=True)
    httpd = serve()
    site_port = httpd.server_address[1]
    base = f"http://127.0.0.1:{site_port}"

    profile = tempfile.mkdtemp(prefix="edge-snap-profile-")
    dl_dir = tempfile.mkdtemp(prefix="edge-snap-dl-")
    os.makedirs(os.path.join(profile, "Default"), exist_ok=True)
    with open(os.path.join(profile, "Default", "Preferences"), "w", encoding="utf-8") as f:
        json.dump({
            "download": {"default_directory": dl_dir, "prompt_for_download": False},
            "savefile": {"default_directory": dl_dir},
        }, f)

    dev_port = free_port()
    proc = None
    try:
        proc = subprocess.Popen([
            EDGE,
            f"--user-data-dir={profile}",
            f"--remote-debugging-port={dev_port}",
            f"--disable-extensions-except={ROOT}",
            f"--load-extension={ROOT}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-features=msEdgeSidebarV2",
            f"{base}/index.html",
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        if not wait_devtools(dev_port):
            raise RuntimeError("DevTools 端口没起来，Edge 可能被策略限制")

        sw = find_sw(dev_port)
        check("扩展 service worker 已启动", sw is not None)
        if not sw:
            raise RuntimeError("找不到扩展后台，加载失败")

        ws_url = sw["webSocketDebuggerUrl"]

        # 等页面加载 + 触发懒加载
        time.sleep(2.5)

        # activeTab 权限下扩展读不到 tab.url，这里直接走「当前活动标签页」
        t0 = time.time()
        res = asyncio.run(cdp_eval(
            ws_url,
            """(async () => await globalThis.__snapshotStart(
                { fullPage: true, images: true, fields: true, banner: true, unfix: false, zip: false }
            ))()""",
        ))
        cost = round(time.time() - t0, 1)
        print("耗时 %.1fs" % cost)
        print("结果:", json.dumps({k: v for k, v in (res or {}).items() if k != "failedList"},
                                  ensure_ascii=False)[:700])

        check("采集返回成功", bool(res and res.get("ok")), (res or {}).get("error", ""))
        if not (res and res.get("ok")):
            raise RuntimeError("采集失败")

        folder = res["folder"]
        snap_dir = os.path.join(dl_dir, folder.replace("/", os.sep))
        html_path = os.path.join(snap_dir, "index.html")

        time.sleep(1.5)  # 等文件落盘
        check("下载目录结构正确（index.html）", os.path.exists(html_path), html_path)
        check("图片目录存在", os.path.isdir(os.path.join(snap_dir, "images")),
              os.path.join(snap_dir, "images"))
        imgs = os.listdir(os.path.join(snap_dir, "images")) if os.path.isdir(os.path.join(snap_dir, "images")) else []
        check("图片文件数量正确", len(imgs) == 6, imgs)
        check("data.json 存在", os.path.exists(os.path.join(snap_dir, "data.json")))
        check("README.txt 存在", os.path.exists(os.path.join(snap_dir, "README.txt")))

        vid_dir = os.path.join(snap_dir, "videos")
        vids = os.listdir(vid_dir) if os.path.isdir(vid_dir) else []
        check("视频目录存在", os.path.isdir(vid_dir), vid_dir)
        check("视频文件已下载", len(vids) >= 1, vids)
        if vids:
            vpath = os.path.join(vid_dir, vids[0])
            vsize = os.path.getsize(vpath)
            with open(vpath, "rb") as f:
                vhead = f.read(16)
            check("视频体积正常", vsize > 500000, vsize)
            check("视频是有效 mp4", b"ftyp" in vhead, vhead[:12])

        if os.path.exists(html_path):
            html = open(html_path, encoding="utf-8").read()
            check("HTML 含标题", "测试页标题" in html)
            check("HTML 已剥离 script", "<script" not in html.lower())
            check("HTML 无残留占位符", "%%IMG_" not in html)
            check("HTML 图片指向本地相对路径", html.count('src="images/') >= 4, html.count('src="images/'))
            check("HTML 保留背景图引用", 'images/' in html and ('url(&quot;images/' in html or 'url(images/' in html))
            check("HTML 保留表单值", 'value="测试用户"' in html)
            check("HTML 保留选中项", 'selected' in html)
            check("HTML 引用本地视频", 'src="videos/' in html, html.count('src="videos/'))
            check("HTML 无残留视频占位", "%%VID_" not in html)

        data_path = os.path.join(snap_dir, "data.json")
        if os.path.exists(data_path):
            data = json.load(open(data_path, encoding="utf-8"))
            fields = {f.get("name"): f.get("value") for f in data.get("fields", [])}
            check("字段值正确", fields.get("name") == "测试用户", fields.get("name"))
            check("密码未入库", "secret" not in json.dumps(data, ensure_ascii=False))
            check("表格被抓取", len(data.get("tables", [])) >= 1, len(data.get("tables", [])))
            check("图片清单有本地文件名", all(i.get("localFile") for i in data.get("images", [])),
                  [i.get("localFile") for i in data.get("images", [])])

        # 离线打开快照做视觉与 DOM 校验
        if os.path.exists(html_path):
            with sync_playwright() as p:
                b = p.chromium.launch(channel="msedge", headless=True)
                pg = b.new_page(viewport={"width": 1000, "height": 800})
                pg.goto("file:///" + html_path.replace("\\", "/"))
                pg.wait_for_timeout(1200)
                # 等图片解码完成再断言，否则会比真实结果少一张（竞态）
                try:
                    pg.wait_for_function(
                        "() => Array.from(document.images).every(i => i.complete)",
                        timeout=4000)
                except Exception:
                    pass
                info = pg.evaluate("""() => {
                    const v = document.querySelector('video');
                    return {
                        total: document.images.length,
                        imgs: Array.from(document.images).filter(i => i.naturalWidth > 0).length,
                        broken: Array.from(document.images).filter(i => i.complete && i.naturalWidth === 0).length,
                        videoPoster: v ? (v.getAttribute('poster') || '') : '',
                        textLen: document.body.innerText.length,
                        canvasImg: !!document.querySelector('[data-snapshot-canvas]'),
                        iframeBox: !!document.querySelector('[data-snapshot-iframe]'),
                        banner: !!document.querySelector('[data-snapshot-banner]')
                    };
                }""")
                print("离线页面:", info)
                # 图片文件 6 张，其中视频封面挂在 <video poster> 上，所以 <img> 只剩 5 个
                check("离线图片全部可显示", info["imgs"] == info["total"] and info["total"] >= 5, info)
                check("视频封面已保留", info["videoPoster"], info)
                check("离线无破图", info["broken"] == 0, info)
                check("离线正文可读", info["textLen"] > 300, info["textLen"])
                check("canvas 已转图片", info["canvasImg"])
                check("iframe 已替换占位", info["iframeBox"])
                pg.screenshot(path=os.path.join(ART, "snapshot.png"), full_page=True)
                b.close()

            shutil.copy(html_path, os.path.join(ART, "sample-index.html"))
            if os.path.exists(data_path):
                shutil.copy(data_path, os.path.join(ART, "sample-data.json"))

    except Exception as e:
        traceback.print_exc()
        FAILED.append("异常: " + repr(e))
    finally:
        httpd.shutdown()
        if proc:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    print("\n==== 结果 ====")
    print("通过:", len(PASSED), "失败:", len(FAILED))
    for f in FAILED:
        print(" -", f)
    print("下载目录:", dl_dir)
    return 0 if not FAILED else 1


if __name__ == "__main__":
    sys.exit(main())
