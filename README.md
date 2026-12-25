# Tally-WAPI Bridge

A standalone **Node.js + Express** bridge that connects **Tally ERP** to the **WhatsApp API (`sendmypdf.in`)** with a priority delivery queue, image rate-code stamping, catalog separator handling, and a real-time dark-mode operations dashboard.

---

## Features

- **Priority Queue Engine**
  - **Priority 1 (`PDF`):** Invoices & PDF documents routed to `/api/messages/send-file`.
  - **Priority 2 (`Text`):** Text messages & review reminders routed to `/api/messages/send-text`.
  - **Priority 3 (`Photo`):** Product images (`.jpg`, `.jpeg`, `.png`, `.webp`) routed to `/api/messages/send-image`.
- **Automatic Rate-Code Stamping** (`jimp`)
  - Burns text banners onto images and optionally encodes `Rs.<digits>` first digits using the rate map (`1→A`, `2→B`, ..., `0→J`).
- **Catalog Separator (`!!!`)**
  - Automatically sends `"!!!"` after more than 4 consecutive photos for the same item, and as a safety break after 50 consecutive photos.
- **Resilient Delivery**
  - Automatic retries (up to 3 attempts per task), 15s request timeout, and persistent delivery history (`whatsapp_history.json`, latest 500 records).
- **Modern Operations Dashboard** (`/dashboard`)
  - Full-display dark-mode UI with fixed header & KPI cards (`Queue Status`, `Pending Queue`, `Delivered`, `Failed`, `Success Rate`).
  - Stacked **Live Activity Feed** (SSE `/api/stream` with auto-reconnect, filter pills, expandable raw logs) and **Delivery History** (search, status/type filters, pagination, expandable errors, CSV export, retry single/all failed).
  - Built-in **Test Message** sender and in-page confirmation modals.

---

## Requirements

- **Node.js** `18+` (uses built-in `fetch` and `AbortSignal.timeout`)
- **npm** `9+`
- Active WhatsApp device & API key from **[sendmypdf.in](https://sendmypdf.in)**
- Public HTTPS server/URL serving PDFs and images (for `send-file` / `send-image`)

---

## Setup Guide

### 1. Clone the repository
```bash
git clone https://github.com/anuragkumarsingh134/Tally-wapi.git
cd Tally-wapi
```

### 2. Install dependencies
```bash
npm install
```

### 3. Configure environment variables
Copy `.env.example` to `.env`:
```powershell
Copy-Item .env.example .env
```
*(Linux/macOS: `cp .env.example .env`)*

Edit `.env` with your real credentials:
```env
PORT=5556
WA_API_URL=https://sendmypdf.in/api/messages
WA_API_KEY=your_sendmypdf_api_key
WA_DEVICE_ID=your_connected_device_id
PDF_BASE_URL=https://your-pdf-domain.com/
PUBLIC_PDF_DIR=H:\HTTPSERVER\PDFS
```

> **Note:** Never commit `.env` to Git. It is already listed in `.gitignore`.

### 4. Start the server
```bash
npm start
```
You should see:
```text
Tally-WAPI Bridge running on port 5556
```

### 5. Open the Dashboard
Visit:
```text
http://localhost:5556/dashboard
```

---

## Configuration Reference

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `5556` | Local HTTP port for the bridge and dashboard. |
| `WA_API_URL` | `https://sendmypdf.in/api/messages` | Base WhatsApp gateway URL. |
| `WA_API_KEY` | *(required)* | API key from your `sendmypdf.in` account. |
| `WA_DEVICE_ID` | *(required)* | Connected WhatsApp device ID. |
| `PDF_BASE_URL` | `https://pdf.infinivps.com/` | Public URL prefix used when only `fileName` or `localPath` is passed. |
| `PUBLIC_PDF_DIR` | `./temp-pdf-photo` | Local folder where photos/stamped images are copied before sending. |

You can override `deviceId`, `apiKey`, `apiUrl`, `pdfBaseUrl`, and `publicPdfDir` per request via query parameters or JSON body.

---

## API Endpoints

All messaging and copy endpoints accept both **`GET` (query parameters)** and **`POST` (JSON body)**.

### 1. Messaging & Queue Endpoints

| Endpoint & Aliases | Method | Required Parameters | Optional Parameters | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `/api/messages/send-file`<br>*(aliases: `/api/send-file`, `/send-file`, `/api/send-pdf-review`, `/send-pdf`)* | `GET` / `POST` | `number` *(or `mobile`/`phone`/`to`)*<br>`url` *(or `fileLink`/`fileUrl`/`link`/`pdfUrl`)* **or** `fileName` *(or `name`)* | `caption`, `item` *(or `itemId`/`itemName`/`catalog`/`catalogId`)*, `deviceId`, `apiKey`, `apiUrl`, `pdfBaseUrl` | PDF → **Priority 1** (`send-file`).<br>Image (`.jpg`/`.jpeg`/`.png`/`.webp`) → **Priority 3** (`send-image`). |
| `/api/messages/send-text`<br>*(aliases: `/api/send-text`, `/send-text`)* | `GET` / `POST` | `number` *(or `mobile`/`phone`/`to`)*<br>`message` *(or `text`/`msg`/`body`)* | `type` *(`sales`/`review` uses default review message if `message` is empty)*, `deviceId`, `apiKey`, `apiUrl` | Text → **Priority 2** (`send-text`). |
| `/queue`, `/queue-image` | `GET` / `POST` | `number`<br>+ `localPath` or `fileUrl`/`url` (or `message` for text) | `type`, `fileName`, `caption`, `stampText`, `useRateCode` (`Yes`), `item`, `publicBaseUrl`, `publicPdfDir`, `deviceId`, `apiKey`, `apiUrl`, `pdfBaseUrl`, `priority` | Auto-detects type (`stamp` / `text` / `pdf` / `file`). Copies `localPath` to `PUBLIC_PDF_DIR`. |
| `/queue-stamp` | `GET` / `POST` | `number`, `localPath`, `stampText` | `fileName`, `useRateCode` (`Yes`), `item`, `publicBaseUrl`, `publicPdfDir`, `deviceId`, `apiKey`, `apiUrl` | Forces stamping mode, adds text banner, then queues as photo. |
| `/queue-text` | `GET` / `POST` | `number`, `message` | `deviceId`, `apiKey`, `apiUrl` | Forces `type: 'text'` and queues at **Priority 2**. |

> **Phone Normalization:** 10-digit numbers (e.g. `9876543210`) automatically get `91` prepended (`919876543210`).

### 2. Local File Copy & Stamping Endpoints

| Endpoint | Method | Required Parameters | Optional Parameters | Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `/copy` | `GET` / `POST` | `src`, `dest` | `stampText`, `useRateCode` (`Yes`) | Copies file locally (or queues background stamping if `stampText` is provided). |
| `/api/stamp-and-copy` | `GET` / `POST` | `src`, `dest`, `stampText` | `useRateCode` (`Yes`) | Forces background stamping and writes the output image to `dest`. |

### 3. Dashboard, Monitoring & Control Endpoints

| Endpoint | Method | Parameters | Description |
| :--- | :--- | :--- | :--- |
| `/` or `/dashboard` | `GET` | None | Serves the operations dashboard (`dashboard.html`). |
| `/health` | `GET` | None | Returns `{ status, module, port, queue }`. |
| `/api/status` | `GET` | None | Returns `{ queueLength, isProcessing, isPaused }`. |
| `/api/history` | `GET` | None | Returns delivery history array (up to 500 records). |
| `/api/stream` | `GET` | None | Server-Sent Events (SSE) live log stream. |
| `/api/control/:command` | `POST` | `:command` = `pause` \| `resume` \| `clear` \| `clear-history` | Controls the queue or wipes history. |
| `/api/retry/:id` | `POST` | `:id` = history record ID | Re-queues a failed message by ID. |

---

## Quick Usage Examples

### Send PDF (Priority 1)
```text
http://localhost:5556/api/messages/send-file?number=919876543210&url=https://your-pdf-domain.com/invoice.pdf&fileName=invoice.pdf
```

### Send Photo (Priority 3 — auto-routed to `send-image`)
```text
http://localhost:5556/api/messages/send-file?number=919876543210&url=https://your-pdf-domain.com/item.jpg&fileName=item.jpg
```

### Send Text (Priority 2)
```text
http://localhost:5556/api/messages/send-text?number=919876543210&message=Hello%20from%20Tally
```

### Send Local Photo with Rate-Code Stamp
```text
http://localhost:5556/queue-stamp?number=919876543210&localPath=C:\Images\item.jpg&fileName=item.jpg&stampText=Rs.1250&useRateCode=Yes&item=ITEM001
```

### POST JSON Example (`curl`)
```bash
curl -X POST http://localhost:5556/api/messages/send-text \
  -H "Content-Type: application/json" \
  -d '{"number":"919876543210","message":"Hello from Tally"}'
```

---

## Upstream Gateway (`sendmypdf.in`) Mapping

| Task Priority | Local Trigger | Upstream Endpoint | Params Sent |
| :--- | :--- | :--- | :--- |
| **1 — PDF** | `.pdf` file / URL | `GET /api/messages/send-file` | `deviceId`, `apiKey`, `number`, `url`, `fileName` |
| **2 — Text** | Text message | `GET /api/messages/send-text` | `deviceId`, `apiKey`, `number`, `message` |
| **3 — Photo** | `.jpg`, `.jpeg`, `.png`, `.webp` | `GET /api/messages/send-image` | `deviceId`, `apiKey`, `number`, `url`, *(optional)* `caption` |

### Common Upstream Error Codes
| Status | Meaning |
| :--- | :--- |
| `400` | Invalid or missing input parameters |
| `401` | Invalid API key or expired JWT token |
| `403` | Device does not belong to API key owner |
| `404` | Device not found or not connected |
| `429` | Rate limit exceeded (60 req/min) |
| `500` | Internal server error |

---

## Troubleshooting

- **`Invalid API key` after editing `.env`:** Restart the Node server (`Ctrl + C`, then `npm start`). Environment variables are loaded once at startup.
- **`Invalid content type: "image/jpeg". Only PDF files are supported.`:** Make sure you're running the latest `server.js` (which routes `.jpg`/`.jpeg`/`.png`/`.webp` to `send-image` instead of `send-file`).
- **Space in file names/URLs:** URL-encode spaces as `%20` when calling via `GET` query string.
- **Health check:** Open `http://localhost:5556/health` to confirm the server is running and inspect current queue length.

---

## Project Structure

```text
Tally-wapi/
├── server.js          # Express server, priority queue, stamping engine, SSE stream
├── dashboard.html     # Self-contained dark-mode operations dashboard
├── package.json       # Dependencies & start script
├── .env.example       # Environment variable template (safe to commit)
├── .gitignore         # Excludes .env, node_modules, runtime history & logs
└── README.md          # Setup guide & API documentation
```

---

## License

Private / Internal Use.
