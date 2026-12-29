"""Full end-to-end test over the real internet (Cloudflare tunnel), on one Mac.

Host = installed Couchline app (public invite link), Ana = second copy of the
app, Ben = the Chrome extension's player tab (in Electron). Every guest joins
through the public link, so video and chat really go out and back through
Cloudflare. Prints PASS/FAIL per check.

    python3 test/e2e/full.py <scratch-dir>      (needs test.mp4 in scratch-dir)
"""
import json, os, re, subprocess, sys, time

S = sys.argv[1]
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
LINE = re.compile(r'\[E2E (\w+)\] (\w+) (.*?)(?:", source:.*)?$')
LOGS = {'Host': 'e2e-host.log', 'Ana': 'e2e-friendA.log', 'Ben': 'e2e-ben.log'}
CMDS = {'Host': 'host.cmd', 'Ana': 'friendA.cmd', 'Ben': 'ben.cmd'}
results = []

def entries(name, kind):
    out = []
    try:
        for raw in open(os.path.join(S, LOGS[name]), errors='replace'):
            i = raw.find('[E2E ')
            if i < 0: continue
            m = LINE.match(raw[i:].rstrip('\n'))
            if m and m.group(1) == name and m.group(2) == kind: out.append(m.group(3))
    except FileNotFoundError: pass
    return out

def states(name):
    res = []
    for b in entries(name, 'STATE'):
        try: res.append(json.loads(b))
        except Exception: pass
    return res

def last(name):
    s = states(name)
    return s[-1] if s else {}

def cmd(name, line):
    with open(os.path.join(S, CMDS[name]), 'a') as f: f.write(line + '\n')

def wait(cond, timeout, step=0.5):
    end = time.time() + timeout
    while time.time() < end:
        if cond(): return True
        time.sleep(step)
    return False

def check(name, ok, detail=''):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'}  {name}{'  — ' + detail if detail else ''}", flush=True)

def sync(a, b, since):
    A, B = states(a), states(b)
    diffs = []
    for y in B:
        if y['at'] < since or y['paused'] or not y['w']: continue
        x = min(A, key=lambda x: abs(x['at'] - y['at']), default=None)
        if not x or x['paused'] or abs(x['at'] - y['at']) > 1200: continue
        diffs.append(abs(x['t'] + (y['at'] - x['at']) / 1000 - y['t']))
    diffs = diffs[3:]
    return (sum(diffs) / len(diffs), max(diffs), len(diffs)) if diffs else (None, None, 0)

def now_ms(): return int(time.time() * 1000)
def chat_texts(name): return [c for c in entries(name, 'CHAT')]
def stremio(tag): return (f'load http://127.0.0.1:11470/hlsv2/wp-{tag}-{int(time.time())}/master.m3u8?mediaURL=http%3A%2F%2F127.0.0.1%3A8765%2Ftest.mp4'
                          '&videoCodecs=h264&audioCodecs=aac&audioCodecs=mp3&maxAudioChannels=2 shared Stremio movie night')

def cleanup():
    # Only what start.sh started: a Couchline room you have open keeps running.
    for name in ('host', 'ana', 'ben'):
        f = os.path.join(S, name + '.pid')
        if not os.path.exists(f): continue
        pid = open(f).read().strip()
        cmdline = subprocess.run(['ps', '-o', 'command=', '-p', pid], capture_output=True, text=True).stdout if pid else ''
        if '--enable-logging' in cmdline or 'ext-friend.mjs' in cmdline: subprocess.run(['kill', '-TERM', pid])
        os.remove(f)

# ---------------------------------------------------------------- start
cleanup(); time.sleep(2)
print('Starting host, Ana (app) and Ben (extension)…', flush=True)
subprocess.run([os.path.join(ROOT, 'test/e2e/start.sh'), S], check=True)
invite = open(os.path.join(S, 'invite.txt')).read().strip()
check('Host created a public internet invite link', invite.startswith('https://') and 'trycloudflare.com/join/' in invite)
ok = wait(lambda: all(last(n).get('conn') in ('Connected', 'You are hosting') for n in LOGS), 90)
check('Ana and Ben joined through the public link', ok)
ok = wait(lambda: len(last('Host').get('people', [])) == 3, 15)
check('Everyone appears exactly once', ok, str(last('Host').get('people')))

# ---------------------------------------------------------------- YouTube
t0 = now_ms()
cmd('Host', 'load https://www.youtube.com/watch?v=eL1FlU0jxXA')
ok = wait(lambda: all(not last(n).get('paused', True) and last(n).get('w', 0) > 0 for n in ('Host', 'Ana')), 60)
check('YouTube: auto-started for the host and Ana', ok, f"video {last('Ana').get('w')}px")
ben_ready = lambda: any(p.startswith('Ben:') and not p.startswith('Ben:-') for p in last('Host').get('people', []))
check('YouTube: Ben (extension) plays it inside Couchline', wait(ben_ready, 30), str(last('Host').get('people')))
time.sleep(15)
avg, worst, n = sync('Host', 'Ana', t0)
check('YouTube: Ana in sync with the host', bool(n) and avg < 0.3 and worst < 0.6, f'avg {avg:.3f}s, worst {worst:.3f}s over {n} samples' if n else 'no samples')

cmd('Ana', 'pause')
ok = wait(lambda: last('Host').get('paused') and last('Ana').get('paused'), 6)
d = abs(last('Host').get('t', 0) - last('Ana').get('t', 0))
check("YouTube: Ana's pause reaches the host", ok and d < 0.6, f'{d:.2f}s apart')
cmd('Host', 'seekfrac 0.5')
ok = wait(lambda: last('Ana').get('t', 0) > 300 and abs(last('Host').get('t', 0) - last('Ana').get('t', 0)) < 1, 10)
check("YouTube: host's seek reaches Ana", ok, f"host {last('Host').get('t')}s, Ana {last('Ana').get('t')}s")
cmd('Host', 'play')
ok = wait(lambda: not last('Host').get('paused') and not last('Ana').get('paused'), 8)
check('YouTube: play resumes for both', ok)

# ---------------------------------------------------------------- chat
cmd('Host', 'chat hello from the host'); cmd('Ana', 'chat hello from Ana'); cmd('Ben', 'chat hello from Ben')
want = ['hello from the host', 'hello from Ana', 'hello from Ben']
ok = wait(lambda: all(all(any(w in c for c in chat_texts(n)) for w in want) for n in LOGS), 10)
check('Chat: every message reaches everyone (app ↔ app ↔ extension)', ok)

# ---------------------------------------------------------------- Stremio
t1 = now_ms()
cmd('Host', stremio('full'))
ok = wait(lambda: all(not last(n).get('paused', True) and last(n).get('w', 0) > 0 for n in LOGS), 75)
check('Stremio: shared stream plays for host, Ana and Ben (auto-start)', ok, last('Host').get('pill', ''))
time.sleep(20)
for who in ('Ana', 'Ben'):
    avg, worst, n = sync('Host', who, t1)
    check(f'Stremio: {who} in sync with the host', bool(n) and avg < 0.3 and worst < 0.6, f'avg {avg:.3f}s, worst {worst:.3f}s over {n} samples' if n else 'no samples')
for who in ('Ana', 'Ben'):
    reqs = last(who).get('tunnelReqs', 0)
    check(f'Stremio: {who} received the video through the public link', reqs > 5, f"{reqs} requests via trycloudflare.com, {last(who).get('tunnelKB')} KB measured")

cmd('Ben', 'pause')
ok = wait(lambda: all(last(n).get('paused') for n in LOGS), 6)
check("Stremio: Ben's pause (extension) reaches everyone", ok)
cmd('Ben', 'play')
ok = wait(lambda: all(not last(n).get('paused') for n in LOGS), 6)
check("Stremio: Ben's play reaches everyone", ok)
cmd('Ana', 'fwd')
ok = wait(lambda: last('Host').get('t', 0) - last('Ana').get('t', 0) > -1 and abs(last('Host').get('t', 0) - last('Ben').get('t', 0)) < 1 and last('Host').get('t', 0) > 25, 8)
check("Stremio: Ana's +10s reaches everyone", ok, f"host {last('Host').get('t')}s, Ben {last('Ben').get('t')}s")

# ---------------------------------------------------------------- remote friend probe (scripts/remote-friend.mjs)
probe = subprocess.run(['node', os.path.join(ROOT, 'scripts/remote-friend.mjs'), invite, '--seconds', '25', '--name', 'Probe'],
                       capture_output=True, text=True, timeout=120)
lines = [l for l in probe.stdout.splitlines() if l.startswith(('PASS', 'FAIL'))]
check('Remote friend script: all its checks pass through the public link', probe.returncode == 0 and bool(lines),
      ' | '.join(l.split('  — ')[0][6:] + (': ' + l.split('  — ')[1][:70] if '  — ' in l else '') for l in lines if 'video' in l or l.startswith('FAIL')) or probe.stderr[-200:])

# ---------------------------------------------------------------- connection speed + quality for friends
ok = wait(lambda: any('Mbps' in x for x in last('Host').get('peopleSub', [])), 15)
check("Speed: the host sees friends' video download speed", ok, ' | '.join(x for x in last('Host').get('peopleSub', []) if 'Mbps' in x))
h0 = last('Ana').get('h', 0)
t2 = now_ms()
cmd('Host', 'quality 854')
ok = wait(lambda: all(last(n).get('h') == 480 and not last(n).get('paused', True) for n in LOGS), 90)
check('Quality: host switches to 480p, everyone reloads at 480p and plays', ok, f"Ana {h0}p -> {last('Ana').get('h')}p, Ben {last('Ben').get('h')}p")
check('Quality: picks up from the same moment', last('Host').get('t', 0) > 20, f"host at {last('Host').get('t')}s")
time.sleep(15)
for who in ('Ana', 'Ben'):
    avg, worst, n = sync('Host', who, t2 + 8000)
    check(f'Quality: {who} in sync with the host at 480p', bool(n) and avg < 0.3 and worst < 0.6, f'avg {avg:.3f}s, worst {worst:.3f}s over {n} samples' if n else 'no samples')

# ---------------------------------------------------------------- host-only controls
cmd('Host', 'lock on')
time.sleep(2)
cmd('Ana', 'pause')
time.sleep(4)
check("Lock: with controls locked, Ana's pause is undone and everyone keeps playing",
      all(not last(n).get('paused', True) for n in LOGS), ', '.join(f"{n} {'paused' if last(n).get('paused') else 'playing'}" for n in LOGS))
check('Lock: Ana is told the host locked the controls', any('locked' in c for c in chat_texts('Ana')))
cmd('Host', 'lock off')
time.sleep(2)

# ---------------------------------------------------------------- subtitles
cmd('Host', 'subs')
ok = wait(lambda: all(last(n).get('sub', '').startswith('Subtitle line') for n in LOGS), 10)
check('Subtitles: shown for host, Ana and Ben', ok, ' / '.join(last(n).get('sub', '') for n in LOGS))

# ---------------------------------------------------------------- voice
for n in LOGS: cmd(n, 'voice')
def voice_ok(n):
    v = last(n).get('voice', {})
    return v.get('states', []).count('connected') >= 2 and v.get('bytesIn', 0) > 10000
ok = wait(lambda: all(voice_ok(n) for n in LOGS), 25)
check('Voice: 3-way call connected and everyone receives audio', ok, ', '.join(f"{n} {last(n).get('voice', {}).get('bytesIn', 0)//1024} KB" for n in LOGS))

# ---------------------------------------------------------------- chat history
before = last('Ana').get('chatCount', 0)
cmd('Ana', 'leave')
ok = wait(lambda: last('Ana').get('screen') == 'setup', 8)
check('History: Ana left the room', ok)
cmd('Host', 'chat this was sent while Ana was away')
time.sleep(2)
cmd('Ana', f'rejoin {invite}')
ok = wait(lambda: last('Ana').get('conn') == 'Connected' and last('Ana').get('screen') == 'room' and last('Ana').get('chatCount', 0) >= before + 1, 20)
check('History: after rejoining, Ana has the full chat incl. what she missed', ok, f"{before} → {last('Ana').get('chatCount')} messages")

# ---------------------------------------------------------------- host leaves
host_pid = int(open(os.path.join(S, 'host.pid')).read())
subprocess.run(['kill', '-TERM', str(host_pid)])
ok = wait(lambda: all(last(n).get('screen') == 'setup' and 'host closed' in last(n).get('error', '') for n in ('Ana', 'Ben')), 15)
check('Host quits: Ana and Ben are told "The host closed the room"', ok, ' / '.join(f"{n}: {last(n).get('error', '')}" for n in ('Ana', 'Ben')))

cleanup()
print(f"\n{sum(results)}/{len(results)} checks passed", flush=True)
sys.exit(0 if all(results) else 1)
