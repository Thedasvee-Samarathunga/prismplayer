"""2.3.1 in a real browser: the Prism window and the phone page side by side (needs: node, ffmpeg, playwright).
   The window shows what the phone plays in Stream mode and steers it; the phone shows the window's visualisers.
   python test/e2e_v23.py          (PRISM_CHROMIUM=/path/to/chrome can point playwright at a specific browser)"""
import json, os, random, subprocess, tempfile, time, urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
tmp = tempfile.mkdtemp(prefix='prism-e2e23-')
music, data = os.path.join(tmp, 'music', 'The Lantern Club', 'Lights'), os.path.join(tmp, 'data')
os.makedirs(music)
fails = []
def check(name, cond, extra=''):
    print(('PASS ' if cond else 'FAIL ') + name + ((' ' + str(extra)) if extra != '' else ''))
    if not cond: fails.append(name)
def run(*a): subprocess.run(a, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

cover = os.path.join(tmp, 'cover.jpg')
run('ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'gradients=s=300x300:c0=0xff6b9d:c1=0x3a1c71', '-frames:v', '1', cover)
for n, (title, f) in enumerate([('Paper Moon', 330), ('River Glass', 520)], 1):
    run('ffmpeg', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=%d:duration=40' % f, '-i', cover, '-map', '0:a', '-map', '1:v', '-c:v', 'copy', '-disposition:v', 'attached_pic',
        '-metadata', 'title=' + title, '-metadata', 'artist=The Lantern Club', '-metadata', 'album=Lights', '-metadata', 'track=%d' % n, os.path.join(music, '0%d.mp3' % n))
with open(os.path.join(music, '01.lrc'), 'w') as fh:
    fh.write(''.join('[00:%02d.00]Line %d\n' % (i * 3, i) for i in range(1, 13)))

port = 17000 + random.randint(0, 800)
srv = subprocess.Popen(['node', os.path.join(ROOT, 'scripts', 'dev.js'), '--data', data, '--music', os.path.dirname(os.path.dirname(music)), '--port', str(port), '--no-open'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
url, rurl = 'http://127.0.0.1:%d' % port, 'http://127.0.0.1:%d' % (port + 1)
def api(path, body=None, method=None):
    req = urllib.request.Request(url + path, data=json.dumps(body).encode() if body is not None else None, method=method or ('POST' if body is not None else 'GET'), headers={'Content-Type': 'application/json'})
    return json.loads(urllib.request.urlopen(req).read() or b'{}')
try:
    for _ in range(50):
        try: urllib.request.urlopen(url + '/api/health'); break
        except Exception: time.sleep(0.2)
    api('/api/settings', {'remote': {'enabled': True, 'port': port + 1}, 'lyrics': {'online': False}}, 'PUT')
    api('/api/remote/password', {'password': 'lantern-light'})
    exe = os.environ.get('PRISM_CHROMIUM')
    with sync_playwright() as p:
        args = ['--autoplay-policy=no-user-gesture-required'] + (['--no-sandbox'] if exe else [])
        b = p.chromium.launch(executable_path=exe, args=args) if exe else p.chromium.launch(args=args)
        errs = []
        def watch(pg, who):
            pg.on('console', lambda m: errs.append(who + ': ' + m.text) if m.type == 'error' and '404' not in m.text and 'INCOMPLETE_CHUNKED' not in m.text else None)
            pg.on('pageerror', lambda e: errs.append(who + ' PAGEERR ' + str(e)))
        win = b.new_page(viewport={'width': 1400, 'height': 860}); watch(win, 'window')
        win.goto(url); win.wait_for_function('window.__prism && window.__prism.S.list.length >= 2', timeout=20000); win.wait_for_timeout(800)
        win.dblclick('#lib-list .lib-row.kind-album >> nth=0'); win.wait_for_function("window.__prism.P.state === 'playing'", timeout=15000); win.wait_for_timeout(1500)
        W = lambda js: win.evaluate(js)
        ph = b.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True).new_page(); watch(ph, 'phone')
        Ph = lambda js: ph.evaluate(js)
        ph.goto(rurl + '/'); ph.fill('#pw', 'lantern-light'); ph.click('#login button[type=submit]'); ph.wait_for_selector('#app:not([hidden])'); ph.wait_for_timeout(1500)
        # ---- the small fixes
        check('the disconnect button is a drawn icon (no missing-symbol box)', ph.evaluate("!!document.querySelector('#logout svg') && !/\\u23fb/.test(document.getElementById('logout').textContent)"))
        bg = ph.evaluate("getComputedStyle(document.getElementById('lyr-btn')).backgroundColor")
        check('the Lyrics button is solid, like the window\'s', bg.startswith('rgb(') or bg.endswith(', 1)'), bg)
        # ---- visualizer in Remote mode: the window's analysis
        ph.click('#tabs [data-tab=vizpane]'); ph.wait_for_timeout(2500)
        fr = Ph("(() => { const r = window.__prism.VZ.remote; return r ? { live: r.live, sr: r.sr, loud: Math.max(...r.freq) } : null })()")
        check('remote: the window\'s visualiser frames reach the phone', fr and fr['live'] and fr['loud'] > -80, fr)
        lit = Ph("(() => { const c = document.getElementById('vizc'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n })()")
        check('remote: the spectrum is drawn', lit > 500, lit)
        ph.select_option('#vizsel', 'scope'); ph.wait_for_timeout(500)
        ph.screenshot(path=os.path.join(tmp, 'phone-viz-remote.png'))
        options = Ph("Array.from(document.querySelectorAll('#vizsel option')).map(o => o.value)")
        check('every visualiser but Milkdrop', len(options) == 12 and 'milkdrop' not in options, options)
        ph.select_option('#vizsel', 'spectrum')
        # ---- Stream: the phone plays, the window shows it (quietly) instead of pausing
        ph.click('#tabs [data-tab=queue]'); ph.wait_for_timeout(300)
        ph.click('#modes [data-mode=stream]'); ph.wait_for_timeout(2500)
        check('stream: the phone plays', Ph('!window.__prism.audio.paused'))
        k = W("({ kind: window.__prism.engine.kind, state: window.__prism.P.state, title: window.__prism.P.cur && window.__prism.P.cur.track.title, pos: window.__prism.engine.position })")
        check('the window follows the phone: same song, playing, without its own output', k['kind'] == 'phone' and k['state'] == 'playing' and k['title'] == 'Paper Moon', k)
        check('the window says where it plays', 'Playing on your phone' in win.inner_text('.toasts'))
        win.wait_for_timeout(1500)
        d = abs(W('window.__prism.engine.position') - Ph('window.__prism.audio.currentTime'))
        check('the window\'s time follows the phone', d < 1.2, round(d, 2))
        win.screenshot(path=os.path.join(tmp, 'window-follows.png'))
        # ---- the window steers the phone
        win.click('#b-play'); win.wait_for_timeout(1800)
        check('pause in the window pauses the phone', Ph('window.__prism.audio.paused'))
        win.click('#b-play'); win.wait_for_timeout(1800)
        check('play in the window plays the phone', not Ph('window.__prism.audio.paused'))
        win.click('#b-next'); win.wait_for_timeout(2500)
        check('next in the window: the phone plays the next song', ph.inner_text('#title') == 'River Glass', ph.inner_text('#title'))
        check('… and the window shows it', W('window.__prism.P.cur.track.title') == 'River Glass')
        ph.click('#prev'); ph.wait_for_timeout(2000)
        check('a song changed on the phone shows in the window', W('window.__prism.P.cur.track.title') == 'Paper Moon')
        # the end of a song: the next one, already loading in the second player, starts at once; the window follows
        ph.wait_for_timeout(3000)
        check('the next song is loading in the background', Ph("window.__prism.audio !== document.getElementById('audio2') ? document.getElementById('audio2').src.includes('/r/audio') : document.getElementById('audio').src.includes('/r/audio')"))
        Ph("(() => { const a = window.__prism.audio; a.currentTime = a.duration - 1.2; })()"); ph.wait_for_timeout(2500)
        check('end of a song: the next one plays straight on', ph.inner_text('#title') == 'River Glass' and not Ph('window.__prism.audio.paused') and Ph('window.__prism.audio.currentTime') > 0.3, (ph.inner_text('#title'), Ph('window.__prism.audio.currentTime')))
        win.wait_for_timeout(1200)
        check('… and the window follows', W('window.__prism.P.cur.track.title') == 'River Glass')
        ph.click('#prev'); ph.wait_for_timeout(2000)
        check('back to the first song', ph.inner_text('#title') == 'Paper Moon' and W('window.__prism.P.cur.track.title') == 'Paper Moon')
        hist0 = len(api('/api/stats/history')['plays'])
        # ---- visualizer in Stream mode: the phone's own audio
        ph.click('#tabs [data-tab=vizpane]'); ph.wait_for_timeout(2000)
        check('stream: the visualiser uses the phone\'s own audio', Ph('!!window.__prism.VZ.g') and not Ph('window.__prism.audio.paused'))
        loud = Ph("(() => { const g = window.__prism.VZ.g; g.mono.getFloatFrequencyData(g.fb); return Math.max(...g.fb) })()")
        check('… with sound in it (the music still plays through)', loud > -70, round(loud, 1))
        ph.screenshot(path=os.path.join(tmp, 'phone-viz-stream.png'))
        # ---- "Play here" in the window: the phone hands the music back
        at = Ph('window.__prism.audio.currentTime')
        win.click('.toast .toast-btn'); win.wait_for_timeout(3000)
        k = W("({ kind: window.__prism.engine.kind, state: window.__prism.P.state, title: window.__prism.P.cur.track.title, pos: window.__prism.engine.position })")
        check('Play here: the window plays again, same song and place', k['kind'] != 'phone' and k['state'] == 'playing' and k['title'] == 'Paper Moon' and k['pos'] >= at - 0.5, (k, round(at, 2)))
        check('… the phone stopped and is a remote again', Ph('window.__prism.audio.paused') and Ph('window.__prism.mode') == 'remote')
        check('… the notice is gone', 'Playing on your phone' not in win.inner_text('body'))
        check('the window did not count the phone\'s plays itself', len(api('/api/stats/history')['plays']) == hist0)
        check('no page errors', not errs, errs[:4])
        b.close()
finally:
    srv.terminate()
print('FAILS:', fails)
print('shots in', tmp)
