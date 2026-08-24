# Processes

The process table: what is running, what it costs, and the two things you want to do about it.

## What it adds

| Where | What |
|---|---|
| Sidebar | **Processes** page — a System strip (CPU total, memory, load average, and swap when the machine has any), then a sortable and filterable table of up to 400 processes with kill and renice, groupable by user or by parent process |
| Sidebar | **Sub services** page — every poller, shell and stream the Bored Manager server itself is running, with what each one costs in CPU and RAM (measured on the server's own host) |

This module contributes no Overview widget. The **Top processes** card on the Overview is the app's own, fed by the core top-consumers collector, so it stays whether this module is installed or not — and the **App services** card is the compact version of the Sub services page.

## What it runs on the target

The table is pulled while the page is open, not collected in the background:

```sh
ps axo pid,ppid,user:20,pcpu,pmem,rss,stat,etime,args --sort=-pcpu --no-headers | head -n 400
kill -TERM <pid> / kill -KILL <pid>      # elevated only when a plain kill is denied
renice -n <n> -p <pid>                   # always elevated
```

The Sub services page runs nothing on the target at all: it reads the same app-services report the Overview card uses, which the server measures about itself.

## Settings it reads

| Setting | Effect |
|---|---|
| Update intervals → **Processes** (fast) | how often the table refreshes while the page is open; `paused` stops it updating (switch back to a speed to resume — the table has no refresh button of its own). The app also uses this same key for the Overview top-consumers card, which is why it stays listed in Settings even with this module switched off. |

## Files

```
main/index.ts             activate(): registers list / kill / renice, no poller
main/service.ts           the ps command, its parser and the two actions
ui/pages/main.json        the System strip and the process table
ui/pages/subservices.json the app-services summary and table
```
