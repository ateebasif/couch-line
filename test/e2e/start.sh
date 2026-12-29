#!/bin/zsh
# Starts a 3-person end-to-end session: Host (installed app, public link),
# Ana (second copy of the installed app) and Ben (extension player tab).
# Usage: test/e2e/start.sh <scratch-dir>   (needs test.mp4 there; serves it on :8765)
S=$1; R=${0:a:h:h:h}; APP=/Applications/Couchline.app/Contents/MacOS/Couchline
cd $S || { echo "missing test folder: $S"; exit 1; }
rm -f invite.txt host.pid ana.pid ben.pid e2e-host.log e2e-friendA.log e2e-ben.log; : > host.cmd; : > friendA.cmd; : > ben.cmd
pgrep -f "http.server 8765" >/dev/null || (nohup python3 -m http.server 8765 --bind 127.0.0.1 >/dev/null 2>&1 &)
mk() { sed -e "s#__ROLE__#$1#" -e "s#__NAME__#$2#" -e "s#__CMD_URL__#http://127.0.0.1:8765/$3#" "$R/test/e2e/driver.js"; }
COUCHLINE_FAKE_MEDIA=1 COUCHLINE_USER_DATA=$(mktemp -d) COUCHLINE_WINDOW=1150x700 COUCHLINE_SCREENSHOT=$S/e2e-host-final.png COUCHLINE_SCREENSHOT_DELAY=1500000 COUCHLINE_SCREENSHOT_JS="$(mk host Host host.cmd)" nohup $APP --enable-logging > $S/e2e-host.log 2>&1 &
echo $! > $S/host.pid
for i in {1..40}; do sleep 2; grep -q "\[E2E Host\] INVITE" $S/e2e-host.log && break; done
grep -oE "\[E2E Host\] INVITE [^\"]*" $S/e2e-host.log | head -1 | awk '{print $4}' > $S/invite.txt
COUCHLINE_FAKE_MEDIA=1 COUCHLINE_USER_DATA=$(mktemp -d) COUCHLINE_WINDOW=1150x700 COUCHLINE_SCREENSHOT=$S/e2e-friendA-final.png COUCHLINE_SCREENSHOT_DELAY=1500000 COUCHLINE_SCREENSHOT_JS="$(mk friend Ana friendA.cmd)" nohup $APP --enable-logging > $S/e2e-friendA.log 2>&1 &
echo $! > $S/ana.pid
(cd $R && nohup ./node_modules/.bin/electron test/e2e/ext-friend.mjs $S $S/ben.cmd Ben > $S/e2e-ben.log 2>&1 & echo $! > $S/ben.pid)
echo "invite: $(sed -E 's#/join/.*#/join/…#' $S/invite.txt)"
