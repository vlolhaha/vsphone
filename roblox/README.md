# Roblox Account Gen + Gist Stock API

Tool tạo tài khoản Roblox quốc tế, trích xuất `username|password|cookies`, đưa vào **GitHub Gist** làm kho, và phục vụ qua **API** tự động xoá account sau mỗi lần lấy.

Nằm riêng trong thư mục `roblox/`, không đụng vào tool VSPhone ở repo gốc.

## Kiến trúc

```text
registrar.js  -> create Roblox account (HTTP signup + Arkose challenge)
captcha.js    -> solve FunCaptcha qua service 2captcha-compatible / manual
gist-store.js -> kho accounts.txt trên Gist, mutex, sentinel "#hết hàng"
api.js        -> HTTP API: lấy account / stock / nạp / sinh mới
index.js      -> CLI: generate | serve | all | stock | clear
```

Mỗi dòng trong file `accounts.txt` trên Gist có dạng:

```text
username|password|cookies
```

## Cài đặt

```bash
cd /app/vsphone/roblox
npm install
cp .env.example .env     # điền token / captcha key / api keys
```

Token GitHub cần scope `gist`. Gist được tạo ở chế độ **secret**, id lưu vào `state.json`.

```bash
export GITHUB_TOKEN=ghp_xxx
export CAPTCHA_KEY=xxx
export API_KEYS=khoa-bi-mat-1,khoa-bi-mat-2
```

## Chạy

```bash
# tạo N account rồi đóng (chỉ test pipeline, không gọi Roblox)
node src/index.js generate --simulate --count 5

# tạo account thật (cần captcha key + proxy US nếu muốn "quốc tế")
node src/index.js generate --count 10

# chỉ chạy API (kho có sẵn trên gist)
node src/index.js serve --port 3000

# vừa tạo vừa mở API
node src/index.js all --count 10

# xem tồn kho / dọn kho
node src/index.js stock
node src/index.js clear
```

CLI flags: `--count N`, `--parallel N`, `--delay ms`, `--port N`, `--proxy URL`, `--captcha-key KEY`, `--gist-id ID`, `--owner USER`, `--token TOKEN`, `--manual`, `--simulate`, `--config PATH`.

Biến môi trường: `GITHUB_TOKEN`, `GITHUB_USER`, `GIST_ID`, `CAPTCHA_KEY`, `CAPTCHA_API_URL`, `PROXIES` (comma-separated), `API_KEYS`, `PORT`, `COUNT`.

Chạy test:

```bash
npm test
```

## API

Mọi endpoint (trừ `/health`) cần header `x-api-key` khớp một key trong config.

| Method | Endpoint | Kết quả |
|---|---|---|
| `GET` | `/health` | trạng thái + số account tồn |
| `GET` | `/api/account` | trả 1 account, xoá khỏi gist ngay |
| `GET` | `/api/account?format=raw` | trả chuỗi `username\|password\|cookies` |
| `GET` | `/api/stock` | số account còn lại |
| `POST` | `/api/accounts` | nạp account (`{accounts:[...]}` hoặc raw lines) |
| `POST` | `/api/generate` | sinh thêm `{count: N}` trong nền |

```bash
curl -H "x-api-key: khoa-bi-mat-1" http://localhost:3000/api/account
# {"ok":true,"username":"AmberFalcon4821","password":"...","cookies":".ROBLOSECURITY=...","remaining":4}

curl -H "x-api-key: khoa-bi-mat-1" "http://localhost:3000/api/account?format=raw"
# AmberFalcon4821|Pass@123|.ROBLOSECURITY=...; ...

curl -H "x-api-key: khoa-bi-mat-1" http://localhost:3000/api/stock
# {"ok":true,"count":4,"inStock":true,"outOfStockText":"#hết hàng"}
```

Hết hàng trả **404**:

```json
{"ok":false,"error":"hết hàng","remaining":0}
```

## Chi tiết kỹ thuật

### 1. Đăng ký Roblox (`src/registrar.js`)

1. `GET https://www.roblox.com/home` lấy CSRF token từ `<meta name="csrf-token" data-token="...">`, đồng thời ăn cookie của phiên. Fallback: probe `POST /v2/signup` và đọc header `x-csrf-token`.
2. `POST https://auth.roblox.com/v2/signup` với payload đăng ký. Roblox trả `403` kèm header `rblx-challenge-id` và `rblx-challenge-metadata` (base64 của JSON chứa `dataExchangeBlob`, `unifiedCaptchaId`, `actionType`). Một số response cũ nhét `captchaId,blob` vào `errors[0].fieldData` — code xử lý cả hai.
3. Lấy public key Arkose từ `GET https://apis.roblox.com/captcha/v1/metadata` → `funCaptchaPublicKeys.ACTION_TYPE_WEB_SIGNUP`, có fallback hardcode.
4. Giải FunCaptcha qua `src/captcha.js`, mode `service` (endpoint `createTask` / `getTaskResult` tương thích 2captcha, anti-captcha, capmonster) hoặc `manual` (in blob, đợi token dán vào terminal).
5. `POST https://apis.roblox.com/challenge/v1/continue` với `challengeId`, `challengeMetadata` (đã gắn `captchaToken`), `challengeType: "captcha"`.
6. `POST /v2/signup` lần 2, kèm header `rblx-challenge-id`, `rblx-challenge-type`, `rblx-challenge-metadata` (base64 metadata đã giải), `x-retry-attempt: 1`. Payload có `captchaId`, `captchaToken` và tuỳ chọn `secureAuthenticationIntent` (ECDSA P-256 ký `clientPublicKey || timestamp || serverNonce`, nonce lấy từ `/hba-service/v1/getServerNonce`).
7. Cookie thu từ jar, ưu tiên `.ROBLOSECURITY`, ghép thành chuỗi `name=value; ...`.

Mỗi account thử lại tối đa `register.maxAttempts` lần, sinh username/password mới mỗi lần. `proxies` được chọn ngẫu nhiên và đưa qua `undici.ProxyAgent` cho toàn bộ flow — cùng IP cho mọi request là điều kiện để captcha service giải đúng blob.

### 2. Kho Gist (`src/gist-store.js`)

- Đọc bằng `GET /gists/:id` qua GitHub API (không dùng raw URL) để tránh CDN cache trả dữ liệu cũ trong lúc lấy account.
- Ghi bằng `PATCH /gists/:id`. Mọi thao tác đọc-sửa-ghi đi qua **mutex FIFO** trong tiến trình, nên 50 request cùng lúc vẫn không trùng account.
- `push()` loại trùng theo username; nạp lại sau khi hết hàng sẽ **thay thế** marker bằng account mới, không để marker đè lên đầu danh sách.
- `take()` lấy dòng đầu, xoá nó. Nếu đó là dòng cuối, ghi `#hết hàng` thay vì chuỗi rỗng. `_write()` còn có lớp guard: nội dung `trim()` rỗng sẽ tự đổi thành marker — GitHub trả **422** nếu gửi file rỗng hoặc xoá hết file trong gist.
- File `accounts.txt` luôn tồn tại với nội dung không rỗng, kể cả lúc hết hàng.

### 3. API (`src/api.js`)

Node `http` thuần, không dependency framework. `/api/account` gọi `store.take()` rồi trả JSON (hoặc raw). Khi `take()` trả `null`, API trả 404 kèm `error: "hết hàng"` — lúc đó gist đã được đảm bảo chứa marker.

`POST /api/generate` chạy generator trong nền, response 202 ngay để client không bị block.

## Gotchas

- **Captcha là nút thắt.** Service cần đúng IP proxy dùng trong signup; nếu dùng `FunCaptchaTaskProxyless` thì dịch vụ tự giải bằng IP của họ, blob vẫn thường được chấp nhận nhưng tỉ lệ tuỳ service. Chuyển `taskType` sang `FunCaptchaTask` để truyền proxy cùng task.
- **Mutex là trong tiến trình.** Chạy nhiều process chung một gist sẽ mất atomicity. Giữ một instance API, hoặc dùng `POST /api/generate` để sinh account ngay trong process đó.
- **Rate limit GitHub.** Mỗi lần lấy account là 1 GET + 1 PATCH. Với token cá nhân ~5000 request/giờ; đủ cho vài account/phút, không đủ cho dispensing tần số cao.
- **Gist là secret, không phải encrypted vault.** Ai có link raw URL thì đọc được nội dung. Giữ `state.json` và `.env` ngoài git (đã có `.gitignore`).
- `--simulate` tạo account giả để test toàn bộ luồng gist/API mà không tốn captcha hay proxy.
