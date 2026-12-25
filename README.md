<div align="center">

# Tally-WAPI Bridge

**Minimal, standalone Node.js bridge connecting Tally ERP to WhatsApp (`sendmypdf.in`).**

![Node.js](https://img.shields.io/badge/Node.js-18%2B-18181b?style=flat-square&logo=node.js&logoColor=10b981)
![Express](https://img.shields.io/badge/Express-4.x-18181b?style=flat-square&logo=express&logoColor=fafafa)
![Gateway](https://img.shields.io/badge/Gateway-sendmypdf.in-18181b?style=flat-square&labelColor=09090b&color=38bdf8)
![Port](https://img.shields.io/badge/Port-5556-18181b?style=flat-square&labelColor=09090b&color=a78bfa)

[Quick Start](#quick-start) · [Endpoints](#api-reference) · [Examples](#examples) · [Dashboard](#dashboard) · [Troubleshooting](#troubleshooting)

</div>

---

```text
Tally ERP  ──►  Tally-WAPI Bridge (:5556)  ──►  sendmypdf.in  ──►  WhatsApp
                  ├── P1: PDF   (send-file)
                  ├── P2: Text  (send-text)
                  └── P3: Photo (send-image + optional stamp & !!! separator)
```

## Highlights

- **Priority Queue** — Invoices (PDF) go out first, text second, product photos third.
- **Image Stamping** — Optional bottom text banner with rate-code encoding (`1→A` … `0→J`) via `jimp`.
- **Catalog Separator** — Automatically sends `!!!` after `> 4` photos of the same item (safety break at `50`).
- **Resilient Delivery** — Up to `3` automatic retries, `15s` timeout, and persistent history (`500` latest records).
- **Real-Time Dashboard** — Full-viewport dark-mode UI with live SSE activity feed, filters, CSV export, and one-click retries.

---

## Quick Start

> **Requires:** Node.js `18+`, a `sendmypdf.in` API key + connected device ID, and a public HTTPS URL serving your PDFs/photos.

```bash
# 1. Clone & install
git clone https://github.com/anuragkumarsingh134/Tally-wapi.git
cd Tally-wapi
npm install

# 2. Configure environment (copy .env.example → .env)
cp .env.example .env          # PowerShell: Copy-Item .env.example .env

# 3. Start the bridge
npm start
```

Open **`http://localhost:5556/dashboard`** once you see `Tally-WAPI Bridge running on port 5556`.

### Environment Variables (`.env`)

| Key | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `5556` | Local HTTP port for the bridge and dashboard |
| `WA_API_URL` | `https://sendmypdf.in/api/messages` | Upstream WhatsApp gateway base URL |
| `WA_API_KEY` | *required* | Your `sendmypdf.in` API key |
| `WA_DEVICE_ID` | *required* | Connected WhatsApp device ID |
| `PDF_BASE_URL` | `https://pdf.infinivps.com/` | Public URL prefix for `fileName` / `localPath` |
| `PUBLIC_PDF_DIR` | `./temp-pdf-photo` | Local folder mapped to your public HTTP server |

> Never commit `.env` — it is already ignored by `.gitignore`.

---

## API Reference

All messaging & copy routes accept both **`GET` (query string)** and **`POST` (JSON body)**.  
10-digit phone numbers automatically get `91` prepended.

### Messaging & Queue

| Endpoint | Required Params | Optional Params | Notes |
| :--- | :--- | :--- | :--- |
| **`/api/messages/send-file`**<br><sub>`/api/send-file` · `/send-file` · `/send-pdf` · `/api/send-pdf-review`</sub> | `number`<br>`url` *(or `fileName`)* | `caption`, `item`, `deviceId`, `apiKey`, `apiUrl`, `pdfBaseUrl` | PDF → **P1** (`send-file`)<br>Image → **P3** (`send-image`) |
| **`/api/messages/send-text`**<br><sub>`/api/send-text` · `/send-text`</sub> | `number`<br>`message` | `type` *(`sales`/`review`)*, `deviceId`, `apiKey`, `apiUrl` | Text → **P2** (`send-text`) |
| **`/queue`**, **`/queue-image`** | `number` + `localPath` *(or `url`/`message`)* | `fileName`, `caption`, `stampText`, `useRateCode`, `item`, `priority`, `type` | Auto-detects type; copies local file to `PUBLIC_PDF_DIR` |
| **`/queue-stamp`** | `number`, `localPath`, `stampText` | `fileName`, `useRateCode` (`Yes`), `item`, `publicBaseUrl`, `publicPdfDir` | Stamps banner onto image, then queues as photo |
| **`/queue-text`** | `number`, `message` | `deviceId`, `apiKey`, `apiUrl` | Forces text (**P2**) |

### Local File Copy & Stamping

| Endpoint | Required Params | Optional Params | Notes |
| :--- | :--- | :--- | :--- |
| **`/copy`** | `src`, `dest` | `stampText`, `useRateCode` (`Yes`) | Copies file, or queues background stamping if `stampText` is set |
| **`/api/stamp-and-copy`** | `src`, `dest`, `stampText` | `useRateCode` (`Yes`) | Forces background stamping and writes to `dest` |

### Dashboard & Control

| Method & Route | Purpose |
| :--- | :--- |
| `GET /` · `GET /dashboard` | Operations dashboard UI |
| `GET /health` | Health check (`{ status, module, port, queue }`) |
| `GET /api/status` | Live queue state (`{ queueLength, isProcessing, isPaused }`) |
| `GET /api/history` | Delivery history (latest 500 records) |
| `GET /api/stream` | SSE real-time event stream |
| `POST /api/control/:command` | `pause` · `resume` · `clear` · `clear-history` |
| `POST /api/retry/:id` | Re-queue a failed message by history ID |

---

## Examples

```text
# PDF (Priority 1)
http://localhost:5556/api/messages/send-file?number=919876543210&url=https://your-pdf-domain.com/invoice.pdf&fileName=invoice.pdf

# Photo (Priority 3 — auto-routed to send-image)
http://localhost:5556/api/messages/send-file?number=919876543210&url=https://your-pdf-domain.com/item.jpg&fileName=item.jpg

# Text (Priority 2)
http://localhost:5556/api/messages/send-text?number=919876543210&message=Hello%20from%20Tally

# Local photo with rate-code stamp
http://localhost:5556/queue-stamp?number=919876543210&localPath=C:\Images\item.jpg&fileName=item.jpg&stampText=Rs.1250&useRateCode=Yes&item=ITEM001
```

```bash
# POST JSON example
curl -X POST http://localhost:5556/api/messages/send-text \
  -H "Content-Type: application/json" \
  -d '{"number":"919876543210","message":"Hello from Tally"}'
```

---

## Dashboard

Visit `http://localhost:5556/dashboard` for a full-display, internally scrolling operations console:

- **KPI Bar** — Queue status (`IDLE` / `PROCESSING` / `PAUSED`), pending count, delivered, failed (click to filter), and success rate.
- **Live Activity Feed** — Color-coded SSE cards (`PDF`, `TEXT`, `PHOTO`, `STAMP`, `COPY`, `SUCCESS`, `ERROR`, `SEPARATOR`) with filters, auto-scroll toggle, and expandable raw logs.
- **Delivery History** — Search, status/type pills, pagination, expandable errors, CSV export, single & bulk retry, and one-click phone/error copy.
- **Built-in Test Sender** — Send a quick test text without leaving the dashboard.

---

<details>
<summary><strong>Upstream Gateway Mapping & Error Codes</strong></summary>

<br>

| Priority | Local Trigger | `sendmypdf.in` Endpoint | Sent Params |
| :--- | :--- | :--- | :--- |
| **1 — PDF** | `.pdf` file / URL | `GET /api/messages/send-file` | `deviceId`, `apiKey`, `number`, `url`, `fileName` |
| **2 — Text** | Text message | `GET /api/messages/send-text` | `deviceId`, `apiKey`, `number`, `message` |
| **3 — Photo** | `.jpg`, `.jpeg`, `.png`, `.webp` | `GET /api/messages/send-image` | `deviceId`, `apiKey`, `number`, `url`, *(optional)* `caption` |

| HTTP Status | Meaning |
| :--- | :--- |
| `400` | Invalid or missing input parameters |
| `401` | Invalid API key or expired JWT token |
| `403` | Device does not belong to API key owner |
| `404` | Device not found or not connected |
| `429` | Rate limit exceeded (60 req/min) |
| `500` | Internal server error |

</details>

<details>
<summary><strong>Project Structure</strong></summary>

<br>

```text
Tally-wapi/
├── server.js          # Express server, priority queue, stamping engine, SSE stream
├── dashboard.html     # Self-contained dark-mode operations dashboard
├── package.json       # Dependencies & start script
├── .env.example       # Environment variable template
├── .gitignore         # Excludes .env, node_modules, runtime history & logs
└── README.md          # Documentation
```

</details>

---

## Troubleshooting

| Issue | Fix |
| :--- | :--- |
| `Invalid API key` after editing `.env` | Restart Node (`Ctrl + C`, then `npm start`). `.env` is read once at startup. |
| `Invalid content type: "image/jpeg"` | Ensure you are running the latest `server.js` (images route to `send-image`). |
| Spaces in file names / URLs | URL-encode spaces as `%20` when calling via `GET`. |
| Verify server is alive | Check `http://localhost:5556/health`. |

---

<div align="center">
<sub>Built for fast, reliable Tally ERP → WhatsApp delivery · Private / Internal Use</sub>
</div>
