# -*- coding: utf-8 -*-
"""写入链路验收：验证「授权文件夹 → 落盘」这套逻辑本身是否正确。

难点：showDirectoryPicker 必须真人点选，无法自动化。
做法：采集用真实 Edge + CDP（同 e2e_test.py），写盘用 OPFS
（navigator.storage.getDirectory()）替换根目录句柄 —— 它与真实目录
句柄是同一套 FileSystemDirectoryHandle API，能完整验证目录结构、
轮次、去重跳过、图片改写等逻辑。

运行：python test/fsa_test.py
"""
import asyncio
import json
import os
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


async def cdp_eval(ws_url, expression, timeout_ms=120000):
    async with websockets.connect(ws_url, max_size=None, open_timeout=10) as ws:
        await ws.send(json.dumps({
            "id": 1,
            "method": "Runtime.evaluate",
            "params": {"expression": expression, "awaitPromise": True,
                       "returnByValue": True, "timeout": timeout_ms},
        }))
        while True:
            raw = await asyncio.wait_for(ws.recv(), timeout=timeout_ms / 1000 + 10)
            data = json.loads(raw)
            if data.get("id") == 1:
                if "error" in data:
                    raise RuntimeError("CDP: " + json.dumps(data["error"], ensure_ascii=False))
                return data["result"]["result"].get("value")


def main():
    httpd = serve()
    site_port = httpd.server_address[1]
    base = f"http://127.0.0.1:{site_port}"

    profile = tempfile.mkdtemp(prefix="edge-snap-fsa-")
    dev_port = free_port()
    proc = None
    try:
        proc = subprocess.Popen([
            EDGE, f"--user-data-dir={profile}", f"--remote-debugging-port={dev_port}",
            f"--disable-extensions-except={ROOT}", f"--load-extension={ROOT}",
            "--no-first-run", "--no-default-browser-check",
            "--disable-sync", "--disable-features=msImplicitSignin,msEdgeSyncPromo,msEdgeSidebarV2", f"{base}/index.html",
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        if not wait_devtools(dev_port):
            raise RuntimeError("DevTools 没起来")
        sw = find_sw(dev_port)
        check("扩展已加载", sw is not None)
        if not sw:
            raise RuntimeError("扩展未加载")
        # 未打包扩展的 ID 由路径决定，但哈希方式不公开；直接从前一阶段的 SW 地址取
        ext_id = sw["url"].split("/")[2]

        time.sleep(2.5)
        capture = asyncio.run(cdp_eval(
            sw["webSocketDebuggerUrl"],
            """(async () => await globalThis.__snapshotCapture(
                { fullPage: true, images: true, fields: true, dialogs: true, raw: true, banner: true }
            ))()""",
        ))
        check("采集成功", bool(capture and capture.get("ok")), (capture or {}).get("error"))
        if not capture or not capture.get("ok"):
            raise RuntimeError("采集失败，无法继续")
        print("采集：图片 %d 张，字段 %d，弹窗 %d" % (
            len(capture.get("images", [])),
            len((capture.get("data") or {}).get("fields", [])),
            len((capture.get("data") or {}).get("dialogs", []))))
        check("抓到页面内弹窗", len((capture.get("data") or {}).get("dialogs", [])) >= 1,
              [d.get("title") for d in (capture.get("data") or {}).get("dialogs", [])])
        check("抓到原件 HTML", bool(capture.get("rawHtml")), len(capture.get("rawHtml") or ""))

        # 关掉这个 Edge，用 Playwright 另起一个干净 profile（Edge 自动更新后，复用被强杀过的
        # profile 会触发「已在其他会话打开」直接退出；扩展 ID 由路径决定，换 profile 不影响）
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        proc = None
        time.sleep(2)
        profile2 = tempfile.mkdtemp(prefix="edge-snap-fsa2-")

        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                profile2, executable_path=EDGE, headless=False,
                args=[f"--disable-extensions-except={ROOT}", f"--load-extension={ROOT}",
                      "--no-first-run", "--no-default-browser-check",
                      "--disable-sync", "--disable-features=msImplicitSignin,msEdgeSyncPromo"],
            )
            time.sleep(1.5)
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto(f"chrome-extension://{ext_id}/popup/popup.html")
            page.wait_for_timeout(800)

            # 用 OPFS 顶替「用户授权的文件夹」
            res = page.evaluate("""async (capture) => {
                const root = await navigator.storage.getDirectory();
                __snapTest.setRoot(root);
                const r1 = await __snapTest.writeSnapshot(capture);
                const r2 = await __snapTest.writeSnapshot(capture);
                const changed = JSON.parse(JSON.stringify(capture));
                changed.html = changed.html.replace('</body>', '<p>第二轮新增内容</p></body>');
                changed.report.signature = 'deadbeef';
                const r3 = await __snapTest.writeSnapshot(changed);
                return { r1, r2, r3 };
            }""", capture)
            print("写入结果:", json.dumps(res, ensure_ascii=False))

            check("第 1 轮写入成功", bool(res["r1"].get("ok")) and res["r1"].get("round") == 1, res["r1"])
            check("内容未变化时跳过", bool(res["r2"].get("skipped")), res["r2"])
            check("内容变化后新建第 2 轮", res["r3"].get("round") == 2, res["r3"])

            tree = page.evaluate("""async () => {
                const root = await navigator.storage.getDirectory();
                const out = [];
                async function walk(dir, prefix) {
                    for await (const [name, h] of dir.entries()) {
                        if (h.kind === 'directory') await walk(h, prefix + name + '/');
                        else { const f = await h.getFile(); out.push(prefix + name); }
                    }
                }
                await walk(root, '');
                return out;
            }""")
            print("落盘结构:")
            for t in tree:
                print("  ", t)

            required = ['index.html', 'data.json', 'dialogs.json']
            base_dirs = set()
            for t in tree:
                if '/' in t:
                    parts = t.split('/')
                    if len(parts) >= 4:
                        base_dirs.add('/'.join(parts[:3]))

            check("生成了 round-1", any('/round-1/' in t for t in tree))
            check("生成了 round-2", any('/round-2/' in t for t in tree))
            check("保留了原件", any('_raw/round-1.html' in t for t in tree))
            check("每轮都有 index.html/data.json/dialogs.json",
                  all(any(('/round-1/' in t) and t.endswith(f) for t in tree) for f in required))
            check("页面级 README 与 manifest 齐全",
                  any(t.endswith('README.txt') and '/round-' not in t for t in tree) and
                  any(t.endswith('manifest.json') and '/round-' not in t for t in tree))
            imgs = [t for t in tree if '/round-1/images/' in t]
            check("round-1 图片齐全", len(imgs) == 6, imgs)
            vids = [t for t in tree if '/round-1/videos/' in t]
            check("round-1 视频已写入", len(vids) >= 1, vids)
            check("有页面级 manifest", any(t.endswith('manifest.json') and '/round-' not in t for t in tree))

            html = page.evaluate("""async () => {
                const root = await navigator.storage.getDirectory();
                for await (const [site, sh] of root.entries()) {
                    if (sh.kind !== 'directory') continue;
                    for await (const [pg, ph] of sh.entries()) {
                        if (ph.kind !== 'directory') continue;
                        const rd = await ph.getDirectoryHandle('round-1');
                        const f = await (await rd.getFileHandle('index.html')).getFile();
                        return await f.text();
                    }
                }
                return '';
            }""")
            check("快照引用本地图片", 'src="images/' in html, html.count('src="images/'))
            check("无残留占位符", '%%IMG_' not in html)
            check("无脚本", '<script' not in html.lower())

            data = page.evaluate("""async () => {
                const root = await navigator.storage.getDirectory();
                for await (const [site, sh] of root.entries()) {
                    if (sh.kind !== 'directory') continue;
                    for await (const [pg, ph] of sh.entries()) {
                        if (ph.kind !== 'directory') continue;
                        const rd = await ph.getDirectoryHandle('round-1');
                        const f = await (await rd.getFileHandle('data.json')).getFile();
                        return JSON.parse(await f.text());
                    }
                }
                return null;
            }""")
            check("data.json 有弹窗记录", bool(data and data.get('dialogs')), len((data or {}).get('dialogs') or []))
            check("data.json 图片有本地路径",
                  bool(data) and all(i.get('localFile') for i in (data or {}).get('images', [])),
                  [(i.get('localFile')) for i in (data or {}).get('images', [])])

            os.makedirs(os.path.join(ROOT, "test", "artifacts"), exist_ok=True)
            page.screenshot(path=os.path.join(ROOT, "test", "artifacts", "popup.png"), full_page=True)
            ctx.close()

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
    return 0 if not FAILED else 1


if __name__ == "__main__":
    sys.exit(main())
