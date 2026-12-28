# TallyWAPI Bridge — Management Cheat Sheet

**Folder:** `C:\Tally-wapi`  
**Service Name:** `TallyWAPI`  
**Default Port:** `5556` *(replace with `5555` if you switch ports in `.env`)*  
**Dashboard:** `http://localhost:5556`

> **Note:** Open **PowerShell as Administrator** for service control and Defender commands. Run `cd C:\Tally-wapi` first when using `.\nssm.exe`.

---

## 1. Service Control (NSSM)

| Command | What it does |
| :--- | :--- |
| `.\nssm.exe status TallyWAPI` | Check if the service is running (`SERVICE_RUNNING` / `SERVICE_STOPPED`) |
| `.\nssm.exe restart TallyWAPI` | Restart the service after editing `server.js` or `.env` |
| `.\nssm.exe start TallyWAPI` | Start the service |
| `.\nssm.exe stop TallyWAPI` | Stop the service |
| `.\nssm.exe edit TallyWAPI` | Open the NSSM GUI window to tweak settings |
| `.\nssm.exe dump TallyWAPI` | Show all current NSSM configuration parameters |
| `.\nssm.exe remove TallyWAPI confirm` | Uninstall the service (stop it first) |

*Tip: You can also press `Win + R`, type `services.msc`, find **TallyWAPI**, and right-click to Start/Stop/Restart.*

---

## 2. Logs & Debugging

* **View live output log** *(press `Ctrl + C` to exit)*:
  ```powershell
  Get-Content C:\Tally-wapi\logs\output.log -Tail 50 -Wait
  ```

* **View live error log:**
  ```powershell
  Get-Content C:\Tally-wapi\logs\error.log -Tail 50 -Wait
  ```

* **Check the last 100 errors only:**
  ```powershell
  Get-Content C:\Tally-wapi\logs\error.log -Tail 100
  ```

* **Clear log files:**
  ```powershell
  Clear-Content C:\Tally-wapi\logs\output.log
  Clear-Content C:\Tally-wapi\logs\error.log
  ```

---

## 3. API & Queue Checks

* **Health check:**
  ```powershell
  Invoke-RestMethod http://localhost:5556/health
  ```

* **Queue & staging buffer status:**
  ```powershell
  Invoke-RestMethod http://localhost:5556/api/status
  ```

* **Flush all staged photos immediately** *(skips the `BATCH_COLLECT_MS` timer)*:
  ```powershell
  Invoke-RestMethod -Method Post http://localhost:5556/api/flush
  ```

* **Pause / Resume / Clear queue:**
  ```powershell
  Invoke-RestMethod -Method Post http://localhost:5556/api/control/pause
  Invoke-RestMethod -Method Post http://localhost:5556/api/control/resume
  Invoke-RestMethod -Method Post http://localhost:5556/api/control/clear
  ```

---

## 4. Network, Processes & Windows Defender

* **Check what is using port `5556`:**
  ```powershell
  netstat -ano | findstr :5556
  ```

* **Find which process owns a PID from `netstat`:**
  ```powershell
  tasklist /fi "PID eq 1234"
  ```

* **Verify Windows Defender exclusions:**
  ```powershell
  (Get-MpPreference).ExclusionPath
  ```

* **Add Windows Defender exclusions** *(prevents disk scans from slowing down image stamping or locking `whatsapp_history.json`)*:
  ```powershell
  Add-MpPreference -ExclusionPath "C:\Tally-wapi"
  Add-MpPreference -ExclusionPath "H:\HTTPSERVER\PDFS"
  ```

---

## 5. Quick Notes

* Only restart the service (`.\nssm.exe restart TallyWAPI`) when editing `server.js` or `.env`.
* If you only edit `dashboard.html`, just refresh your browser.
* Keep `nssm.exe` inside `C:\Tally-wapi` — the Windows Service depends on that file path.