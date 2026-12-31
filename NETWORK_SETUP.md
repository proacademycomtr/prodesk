<div align="center">

# 🌐 ProDesk — Network Setup

**Connect the Teacher PC and Student PCs over the same Wi-Fi / LAN.**

Server port: **`3001`** · Windows x64

</div>

---

## 📡 How it works

The Teacher app runs the server itself — you don't start a separate server. As long as
every PC is on the same Wi-Fi/LAN, ProDesk Student finds the Teacher PC automatically.
The student app remembers the teacher's stable id, not its IP address. When the school
network gives the Teacher PC a new IP address, students find it again in a few seconds
and reconnect without typing anything.

```
        Router / Switch (192.168.1.1)
                  │
     ┌────────────┼────────────┐
     │            │            │
 Teacher PC   Student PC 1  Student PC 2
 .1.100:3001    .1.101       .1.102
 (server +      (student     (student
  dashboard)     app)         app)
```

---

## 1️⃣ Teacher PC

**Step 1 — Find the IP address:**

```powershell
ipconfig
```

Look under the Wi-Fi or Ethernet adapter for:

```
IPv4 Address. . . . . . . . . . . : 192.168.1.100
```

**Step 2 — Allow ports `3001` (TCP) and `3009` (UDP) through the firewall** (PowerShell, *Run as Administrator*). ProDesk Teacher also tries this itself on every start; the commands below are for older installs or when the app runs without admin rights:

```powershell
New-NetFirewallRule -DisplayName "ProDesk Server" -Direction Inbound -LocalPort 3001 -Protocol TCP -Action Allow
New-NetFirewallRule -DisplayName "ProDesk Discovery" -Direction Inbound -LocalPort 3009 -Protocol UDP -Action Allow
```

> The Windows installer adds these two rules automatically. Run the commands above only
> for source builds or an older install. Port `3009` (UDP) is the automatic teacher search.

**Step 3 — Start the Teacher app** (the server is built in):

```bash
cd teacher-app
npm start
```

> With the packaged installer, just open **ProDesk Teacher** — the server starts automatically.

---

## 2️⃣ Student PC

1. Connect to the **same Wi-Fi/LAN** as the Teacher PC.
2. Start the Student app:

   ```bash
   cd student-app
   npm start
   ```

3. Leave the **Server Address** empty and click **Join Session**. ProDesk Student finds
   the Teacher PC on the same network automatically. When the Teacher PC gets a new IP
   address, the student app finds it again and reconnects by itself.

   > You can still type an address (for example `http://192.168.1.100:3001`) as a fallback
   > when the network blocks the search. Testing on the same PC: `http://localhost:3001`

---

## ✅ Connection test

**Ping test** — from the Student PC:

```powershell
ping 192.168.1.100
```

- ✅ `Reply from 192.168.1.100 ...` → the network is fine
- ❌ `Request timed out` → check the same network / firewall

**Browser test** — open `http://192.168.1.100:3001` in the Student PC's browser.
If the page loads or connects (no timeout), the server is reachable.

---

## 🛠️ Troubleshooting

| Problem | Fix |
|---|---|
| Student can't connect | Check both PCs are on the same network; verify port `3001` (TCP) is open on the teacher PC. |
| Student cannot find the teacher automatically | Allow UDP port `3009` on the teacher PC (firewall rule above). Same subnet/VLAN is required. A saved or typed address still works as a fallback. |
| Two teachers on one network | Each Teacher app has its own id. A new student picks a teacher once from a list; the choice is saved. A student never switches to another teacher automatically. |
| Two teachers on one PC | Start ProDesk Teacher a second time. The second copy uses TCP `3002`, UDP `3010`, its own data folder and the name `<PC> (2)`. ProDesk Student searches UDP `3009`–`3011` and shows both teachers in the picker. |
| Firewall is blocking | The Teacher app tries to add the rules on every start. If it has no admin rights, a warning banner appears with the command to run (admin PowerShell). |
| `EADDRINUSE :3001` | Another ProDesk/server is already running — close it, or run on a different port with `set PORT=3002`. |
| Ping works but no connection | Confirm the Teacher app is actually running and the firewall rule exists. |
| Different network / Wi-Fi | Put them on the same LAN, or join all PCs to one virtual network with a VPN (ZeroTier / Hamachi). The automatic search only works inside one LAN segment. |

---

## 📶 Bandwidth (approximate)

| Feature | Per student |
|---|---|
| Screen preview | ~500 Kbps |
| Remote control | ~10 Kbps |
| File transfer | Depends on file size |

**For 30 students:** ~20 Mbps upload from the Teacher PC, ~1 Mbps per student.
For large classes, prefer wired LAN over Wi-Fi.

---

<div align="center">
<sub>Use within a trusted lab network · Windows-first · ProDesk</sub>
</div>
