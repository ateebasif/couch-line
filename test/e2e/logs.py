"""Reads end-to-end test logs written by test/e2e/driver.js.

  python3 test/e2e/logs.py last  <log> <name>            latest STATE as a summary
  python3 test/e2e/logs.py sync  <logA> <nameA> <logB> <nameB> [since_ms]
                                                         playback offset B vs A while both play
  python3 test/e2e/logs.py chat  <log> <name>            chat lines this participant saw
"""
import json, re, sys

LINE = re.compile(r'\[E2E (\w+)\] (\w+) (.*?)(?:", source:.*)?$')

def entries(path, name, kind=None):
    out = []
    for raw in open(path, errors='replace'):
        i = raw.find('[E2E ')
        if i < 0: continue
        m = LINE.match(raw[i:].rstrip('\n'))
        if not m or m.group(1) != name or (kind and m.group(2) != kind): continue
        out.append((m.group(2), m.group(3)))
    return out

def states(path, name):
    res = []
    for _, body in entries(path, name, 'STATE'):
        try: res.append(json.loads(body))
        except Exception: pass
    return res

cmd = sys.argv[1]
if cmd == 'last':
    s = states(sys.argv[2], sys.argv[3])
    if not s: print(sys.argv[3], ': no state yet'); sys.exit()
    d = s[-1]
    print(f"{sys.argv[3]}: screen={d.get('screen')} error='{d.get('error','')}' t={d['t']} paused={d['paused']} video={d['w']}px conn='{d['conn']}' pill='{d['pill']}' msg='{d['msg']}' sub='{d['sub']}' chat={d['chatCount']} tunnel={d['tunnelReqs']} req/{d['tunnelKB']}KB voice={d['voice']}")
    print('   people:', d['people'])
elif cmd == 'sync':
    a, b = states(sys.argv[2], sys.argv[3]), states(sys.argv[4], sys.argv[5])
    since = int(sys.argv[6]) if len(sys.argv) > 6 else 0
    diffs = []
    for y in b:
        if y['at'] < since or y['paused'] or not y['w']: continue
        x = min(a, key=lambda x: abs(x['at'] - y['at']), default=None)
        if not x or x['paused'] or abs(x['at'] - y['at']) > 1200: continue
        diffs.append(abs(x['t'] + (y['at'] - x['at']) / 1000 - y['t']))
    diffs = diffs[2:]
    if not diffs: print(f"{sys.argv[5]} vs {sys.argv[3]}: no overlapping playback samples"); sys.exit()
    print(f"{sys.argv[5]} vs {sys.argv[3]}: {len(diffs)} samples, avg {sum(diffs)/len(diffs):.3f}s, worst {max(diffs):.3f}s")
elif cmd == 'chat':
    for _, body in entries(sys.argv[2], sys.argv[3], 'CHAT'): print(body)
