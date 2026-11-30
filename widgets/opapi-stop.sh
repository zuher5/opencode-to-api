#!/data/data/com.termux/files/usr/bin/bash
# opencode-to-api widget stopper for Termux:Widget

# Stop opencode-to-api server
PID_FILE="$TMPDIR/opapi.pid"

if [ -f "$PID_FILE" ]; then
    PID=$(cat "$PID_FILE")
    if kill -0 "$PID" 2>/dev/null; then
        kill "$PID"
        termux-notification --remove "opapi"
        termux-toast "opencode-to-api stopped (PID: $PID)"
    else
        termux-toast "opencode-to-api not running"
    fi
    rm -f "$PID_FILE"
else
    # Try to find and kill by port
    PID=$(lsof -ti:18080,18081,18082,18083,18084 2>/dev/null | head -1)
    if [ -n "$PID" ]; then
        kill "$PID"
        termux-toast "opencode-to-api stopped (PID: $PID)"
    else
        termux-toast "opencode-to-api not found"
    fi
fi

# Stop opencode-free-bridge (Bun)
OFB_PID_FILE="$TMPDIR/ofb.pid"
if [ -f "$OFB_PID_FILE" ]; then
    OFB_PID=$(cat "$OFB_PID_FILE")
    if kill -0 "$OFB_PID" 2>/dev/null; then
        kill "$OFB_PID"
        termux-toast "opencode-free-bridge stopped (PID: $OFB_PID)"
    fi
    rm -f "$OFB_PID_FILE"
else
    # Try to find and kill by port 20129
    OFB_PID=$(lsof -ti:20129 2>/dev/null | head -1)
    if [ -n "$OFB_PID" ]; then
        kill "$OFB_PID"
        termux-toast "opencode-free-bridge stopped (PID: $OFB_PID)"
    fi
fi