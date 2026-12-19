# VSPhone Auto-Register

Tool tự động đăng ký tài khoản trên **cloud.vsphone.com** (VSPhone – cloud phone Android).

## Luồng Hybrid (mặc định)

`hybrid: true` trong `config.json` (có thể tắt bằng `"hybrid": false` để quay lại full-browser):

- `checkEmail`, `smsSend`, `login` gọi **trực tiếp API** `https://api.vsphone.com/vsphone`;
- browser **chỉ bật khi cần giải captcha Aliyun**, lấy `captchaVerifyParam` rồi đóng context;
- login bằng mật khẩu (warmup, `/buff?...&mode=login`) **không dùng browser**;
- vẫn đi qua captcha/risk gate của server: nếu VSPhone yêu cầu captcha, tool chạy solver thật và gửi `captchaVerifyParam` hợp lệ;
- response login API đã có `token` và `userId` nên không cần đọc `localStorage`.

Kết quả đăng ký trả về: `email`, `password`/`passwd`, `userId`/`userid`, `token`.

## Chế độ Pool (khuyến dùng) — server trả account `email|password|userId|token`

Khác với chế độ cũ (mỗi request API tự đăng ký một account), chế độ Pool tách làm 2 phần:

1. **Producer đơn luồng** (chạy ngay khi khởi động `server.js`, hoặc chạy riêng bằng `npm run start:producer`):
   dùng **inboxkitten**, tạo account → lưu PostgreSQL → nghỉ **15s** → tạo tiếp.
   Pool **tối đa 50 account**: khi `count >= 50` producer **tạm dừng**, chỉ tạo tiếp khi API lấy bớt (`count < 50`).
2. **API** chỉ lấy account có trong pool:
   - lấy account **cũ nhất** (`ORDER BY created_at ASC`), **không lấy account mới**;
   - account phải **đã tạo ≥ 5 phút** VÀ **còn hạn ≥ 5 phút** (tuổi ≤ 25 phút nếu `maxAge = 30p`);
   - account **còn hạn < 5 phút** (tuổi 25–30p) **không được lấy** — cứ để đến 30p rồi bị cleanup xoá;
   - trả về chuỗi `email|password|userId|token`;
   - **xoá ngay account đó khỏi DB** (tránh 2 request lấy trùng);
   - account **> 30 phút** tự động bị xoá (mỗi lần gọi API + mỗi phút).

```bash
# cần PostgreSQL: đặt DATABASE_URL hoặc config.database.connectionString
export DATABASE_URL="postgres://user:pass@127.0.0.1:5432/vsphone"

# chạy server: producer tự đứng sau, API sẵn sàng
npm run start:server

# tuỳ chọn: bật riêng producer trong tiến trình khác, tắt producer trong server
node src/server.js --no-producer
npm run start:producer -- --delay 15000

# lấy account (cần apiKey trong config.server.apiKeys hoặc API_KEYS env)
curl -H "x-api-key: changeme-key-1" http://localhost:3000/register
# => {"ok":true,"account":"abc123@inboxkitten.com|Pass@123|62202793|zmnRc187...","email":"...","passwd":"...","userid":"62202793","token":"zmnRc187...", ...}

# trả thẳng chuỗi email|password|userId|token
curl -H "x-api-key: changeme-key-1" "http://localhost:3000/register?format=raw"

# xem trạng thái producer / pool
curl http://localhost:3000/health
```

## Dashboard + nút Restart

Mở **`http://<host>:<port>/`** (hoặc `/dashboard`) trong trình duyệt để xem:

- trạng thái producer (running, created/failed, lỗi gần nhất, số lần restart browser);
- pool `/register` (total/ready/fresh/expiring/stale), buff, browser (healthy, RSS…);
- **log gần đây** (ring buffer 800 dòng, lấy qua `GET /logs?lines=150`).

Nhập API key vào ô trên cùng (hoặc mở `?apikey=<key>` — key được lưu trong `localStorage`), rồi bấm **“Restart từ đầu”** → xác nhận. Hệ thống sẽ:

1. `stop()` producer và đợi vòng lặp cũ kết thúc (không đợi hết delay);
2. tăng generation để warmup worker cũ tự thoát;
3. huỷ request `/buff` đang chờ, xoá hàng đợi warmup/buff;
4. đóng browser (`registrar.reset()`) và reset bộ đếm;
5. tạo lại registrar + producer, chạy producer/worker lại từ đầu.

Account đã lưu trong PostgreSQL **không bị xoá**. Trạng thái restart có trong `/health`:

```json
"restart": { "count": 1, "lastAt": "...", "lastReason": "dashboard", "restarting": false, "lastError": null }
```

Endpoint tương đương (dùng API key):

```bash
curl -X POST -H "x-api-key: changeme-key-1" -H 'Content-Type: application/json' \
  -d '{"reason":"dashboard"}' http://localhost:3000/restart
```

## Buff invite — bảng riêng `/buff?invite=<code>`

Chế độ buff dùng **bảng riêng** `public.vsphone_buff`, **không đọc/ghi** `public.vsphone_pool` (bảng đó chỉ dành cho `/register`).

```bash
curl -H "x-api-key: changeme-key-1" "http://localhost:3000/buff?invite=ABC"
# => {"ok":true,"invite":"ABC","email":"...","mode":"register","reusedProducer":false,"attempt":1}
curl http://localhost:3000/health   # xem buff: {total, valid, expired, used, ttlDays}
```

> **Quan trọng:** VSPhone chỉ cộng invite khi **đăng ký tài khoản MỚI** với `?channel=<code>`
> (site lưu channel vào localStorage, chuyển form sang chế độ REGISTER, gửi channel trong
> header + body `/api/user/login` với `loginType=0`). Login account cũ **không cộng invite**,
> dù có truyền `channel`. Vì vậy chế độ mặc định của `/buff` là **`register`**.

Luồng:

1. `/buff?invite=X` **đăng ký account mới** với `?channel=X` → VSPhone ghi nhận invite.
2. Nếu producer đang đăng ký account cho `vsphone_pool` và **chưa submit** `/api/user/login`,
   `/buff` sẽ **chiếm luôn account đang tạo đó**: inject `X` vào channel của request, lưu vào
   `vsphone_buff` và trả về request (`reusedProducer: true`). Không tốn thêm 1 lần captcha.
3. Account được lưu vào `vsphone_buff` và **đánh dấu đã dùng cho đúng invite** trong
   `vsphone_buff_use` (`UNIQUE(account_id, invite_code)`) → invite `X` không dùng lại account này.
4. Account hết hạn (> 7 ngày) **vẫn giữ lại trong bảng buff**, không xoá, chỉ bị loại khỏi kết quả.
   Bảng buff **không cap số lượng**, **không có ngưỡng ready 5 phút**.
5. Producer vẫn là **1 luồng duy nhất**:
   - pool `vsphone_pool` chưa đầy → tạo account vào pool `/register`;
   - pool **đầy 50** → account mới ghi thẳng vào `vsphone_buff`;
   - account pool **quá 30 phút** → **chuyển sang `vsphone_buff`** thay vì xoá;
   - pool chưa đầy + buff còn account ≤ 7 ngày → **kéo ngược về pool**, reset `created_at`.

Chế độ `--buff-mode=login` chỉ login account có sẵn trong buff (**KHÔNG cộng ngọc**, dùng để test).

Cấu hình trong `config.json`:

| Khoá | Mặc định | Ý nghĩa |
|---|---|---|
| `server.buff.enabled` | `true` | bật/tắt endpoint (CLI: `--buff` / `--no-buff`) |
| `server.buff.table` | `vsphone_buff` | bảng buff |
| `server.buff.useTable` | `vsphone_buff_use` | bảng đánh dấu account đã buff cho invite |
| `server.buff.ttlDays` | `7` | hạn account trong buff (CLI: `--buff-ttl-days`) |
| `server.buff.maxAttempts` | `1` | số lần thử lại nếu đăng ký fail (CLI: `--buff-attempts`) |
| `server.buff.mode` | `register` | `register` = cộng invite thật; `login` = chỉ login account cũ |
| `server.buff.timeoutMs` | `240000` | thời gian chờ account producer đang tạo (CLI: `--buff-timeout`) |
| `database.table` | `vsphone_pool` | bảng pool `/register` |

CLI flags: `--buff-mode register|login`, `--buff-timeout <ms>`.

Đo giờ invite trước/sau khi buff (tuỳ chọn, chế độ `register`): thêm `&inviter=<email>|<password>` vào `/buff`
(hoặc `%7C` cho dấu `|`). Response có `inviter.before`, `inviter.after` và `inviter.delta`
(phút + giờ) đọc từ `/api/configure/inviteNewTime`; password/token của inviter không bao giờ
được trả về.

### 12h đến từ đâu?

| Nguồn | Cách tính | Tối đa | Có phải 12h? |
|---|---|---|---|
| **Trial new-user** | `freeTime` (phút) của `/api/newUserGuide/getNewUserGuideConfig_V2` | `720` phút = 12h (có đợt `660` = 11h) | ✅ nguồn 12h duy nhất |
| **Invite** | 3h/friend hợp lệ, tối đa 3 friend/ngày (text của site) | 9h/ngày | ❌ không đủ 12h trong 1 ngày |
| **Share link** | chỉ là hạn của link: 1h/3h/6h/12h/1d/3d/7d | – | ❌ 12h chỉ là hạn link, không cộng giờ vào máy |

Đo thật bằng API thuần (không browser), ngày 2026-12-20:

```text
# account MOI dang ky hom nay (u5hc...):
/api/newUserGuide/getNewUserGuideConfig_V2 -> freeTime=null, guideId=null, showTrial=false
/api/configure/inviteNewTime               -> {"youGetTime":0,"myGetTime":360}
/api/newUserGuide/getNewUserReceiveEquipment?countryCode=HK|US|SG|TW|JP|VN
                                          -> 500 "System is busy, please try again later"

# account cu trong output/:
/api/configure/inviteNewTime               -> {"youGetTime":0,"myGetTime":360}
/api/newUserGuide/getNewUserGuideConfig_V2 -> freeTime=null, guideId=null
```

Lưu ý: `myGetTime=360` xuất hiện cả trên account mới **chưa mời ai**, nên đây là hạn mức/cấu hình
chứ không phải "đã kiếm được 6h". Claim trial từng bị server trả **3316**
(`Too many people are claiming`) hoặc **1084** (`Old user claim failed`); hiện tại account mới
còn không có `guideId` và claim trả **500 System is busy**. Kết luận: 12h chỉ đến từ trial
`freeTime` 720 phút; invite tối đa 9h/ngày; share 12h chỉ là hạn của link. Hiện server không cấp
trial nên chưa thể đạt 12h.

Đo invite thật (cùng ngày): đăng ký 1 account mới với `?channel=vsagtssp4p` (agent có sẵn):

```text
/api/agentUser/invitedUsersDetails -> account moi xuat hien (userStatus=2)   => channel duoc ghi nhan
/api/configure/inviteNewTime       -> truoc {"youGetTime":0,"myGetTime":360}, sau y het  => +0 phut
agent rewardDuration/totalRewardDuration -> 0 -> 0
```

Tức là đăng ký qua invite **có được ghi nhận** nhưng **chưa cộng giờ** (friend chưa "eligible" theo
check email/IP; test này dùng cùng IP cho inviter và invitee). Kể cả khi được cộng thì trần
9h/ngày vẫn nhỏ hơn 12h.

### Trial 12h + share link (`/trial`)

```bash
# CLI: claim trial 12h roi tao share link 12h
node src/trial-claim.js --file output/accounts.txt [--min-hours 11] [--share-hours 12]

# chi doc trial/invite/pads, khong claim
node src/trial-claim.js --file output/accounts.txt --info

# chi tao share link 12h cho may co san (khong claim trial)
node src/trial-claim.js --file output/accounts.txt --share-only --share-hours 12

# API server
curl -X POST -H "x-api-key: changeme-key-1" -H 'Content-Type: application/json' \
  -d '{"account":"email|password","info":true}' http://localhost:3000/trial
```

- `--min-hours N` (mặc định 11) chỉ claim khi `freeTime >= N` giờ.
- `--min-total-hours N` chỉ claim khi **trial + invite** đủ N giờ (0 = tắt).
- `--info`: login, đọc `freeTime`, `inviteNewTime`, danh sách máy; không claim/share.
- `--share-only`: bỏ qua trial, tạo share link `--share-hours` (mặc định 12) cho máy có sẵn.
- `--captcha <param>`: `captchaVerifyParam` nếu server đòi captcha lúc claim.
- Mã lỗi claim: `3316` = busy (retry), `1084` = not eligible.

> `/buff` dùng chung browser headless với producer/warmup nhưng mỗi request mở context riêng và được xếp hàng tuần tự để tránh quá tải.

### Multi-login (flag, mặc định tắt)

Khi bật `--multi-login`, mỗi account vừa được API lấy ra sẽ được xếp vào hàng đợi.
Các browser **headless cực nhẹ** (viewport 640×480, chặn image/font/media, 2 worker mặc định)
sẽ **login → logout → login lại** trong vòng **3 phút** để sinh multi-progress:

```bash
node src/server.js --multi-login --login-workers 4 --login-window 180000
```

| Flag server | Mặc định | Ý nghĩa |
|---|---|---|
| `--no-producer` | – | tắt producer trong server (dùng khi chạy producer riêng) |
| `--producer-delay ms` | `15000` | nghỉ giữa 2 lần tạo account |
| `--producer-jitter ms` | `0` | ngẫu nhiên cộng thêm vào delay |
| `--restart-every-minutes N` | `120` | khởi động lại browser định kỳ mỗi N phút (0 = tắt) để tránh captcha fail liên tục khi chạy lâu |
| `--restart-every-ms N` | `7200000` | như trên nhưng tính bằng mili-giây |
| `--restart-after-failures N` | `5` | khởi động lại browser sau N lần tạo tài khoản thất bại liên tiếp (0 = tắt) |
| `--provider P` | `inboxkitten` | provider lấy mail (mặc định inboxkitten) |
| `--pool-min N` | `300` | tuổi tối thiểu (giây = 5 phút) để API lấy account |
| `--pool-max N` | `1800` | tuổi tối đa (giây = 30 phút); account cũ hơn bị xoá |
| `--pool-min-remaining N` | `300` | hạn còn lại tối thiểu (giây = 5 phút); account sắp hết hạn không bị lấy |
| `--pool-max-accounts N` | `50` | giới hạn cứng số account trong pool; producer dừng khi đạt |
| `--multi-login` | off | bật luồng browser headless login/logout/login |
| `--login-workers N` | `2` | số browser worker |
| `--login-window ms` | `180000` | hạn xử lý (3 phút), quá hạn thì bỏ qua |
| `--db-url URL` | `DATABASE_URL` | connection string PostgreSQL |
| `--db-table T` | `vsphone_pool` | tên bảng pool `/register` |
| `--buff` / `--no-buff` | on | bật/tắt endpoint `/buff` |
| `--buff-ttl-days N` | `7` | hạn account trong bảng buff |
| `--buff-attempts N` | `1` | số account thử lại khi login buff fail |
| `--port N` | `3000` | port lắng nghe |

## Flow tool thực hiện (đúng theo API thật của VSPhone)

| Bước | Việc | API |
|---|---|---|
| 1 | Kiểm tra email đã tồn tại chưa | `GET /api/user/checkEmail` |
| 2 | Bấm **Get code** → mở popup captcha Aliyun → solver tự kéo slider | `POST /api/sms/smsSend` (`smsType=2`) |
| 3 | Tự động đọc mã 6 số trong email (mailbox tạm) | inboxkitten / mail.tm / GuerrillaMail |
| 4 | Điền mã + mật khẩu → **Register and log in** | `POST /api/user/login` (`loginType=0`, `password=md5`) |
| 5 | Lưu `email\|mk` ra file + PostgreSQL | `output/accounts.txt`, bảng `vsphone_pool` |

> **Về captcha:** VSPhone dùng **slider puzzle của Aliyun** (`SceneId 5jvar3wp`, vùng `sgp`) và bắt buộc có nó mới gửi được mã.
> Tool đã **ghép solver** từ repo `vlolhaha/vmos` (`lib/aliyun-captcha.js`), port sang Playwright:
> - bắt `back.png` / `shadow.png` từ network response (fallback: đọc data URL trong DOM);
> - dựng alpha mask của mảnh ghép, dò vị trí gap trên ảnh nền bằng so sánh sáng/texture;
> - quy đổi toạ độ ảnh → toạ độ slider (có nghịch đảo hàm phi tuyến của Aliyun);
> - kéo chuột theo trajectory giống người (tăng tốc → giảm tốc → micro-adjust);
> - chờ ~6s cho POW/risk engine trước khi kéo, tự refresh và thử lại nếu sai.
>
> Mặc định solver chạy tự động. Nếu solver fail (IP bị risk-score cao, ảnh lạ), popup vẫn mở và bạn có thể **kéo slider thủ công** làm fallback — hoặc chạy `--manual` để tắt solver hoàn toàn.

## Cài đặt

```bash
cd vsphone-register
npm install
npx playwright install chromium            # lần đầu
sudo npx playwright install-deps chromium   # nếu thiếu thư viện hệ thống (Linux)
```

## Chạy

```bash
# tạo 5 tài khoản (mặc định), có bật cửa sổ trình duyệt để kéo slider
npm start -- --count 5

# lưu vào PostgreSQL
npm start -- --count 10 --db --db-url "postgres://user:pass@127.0.0.1:5432/vsphone"

# thử 1 tài khoản
npm start -- --count 1

# chỉ kiểm tra email (không đụng captcha) - dùng để test nhanh
node src/index.js --count 1 --dry-run --headless

# test pipeline ghi file + DB mà không gọi website
node src/index.js --count 3 --simulate --provider inboxkitten --db --db-url "postgres://..."
```

Trong lúc chạy, cửa sổ Chromium sẽ mở ra và tự động:

1. điền email → bấm **Login/Register** → vào màn hình đăng ký
2. bấm **Get code** → popup captcha Aliyun hiện lên
3. solver tự đọc ảnh, dò gap, kéo slider → tool tự đọc mã 6 số từ email, điền mã + mật khẩu, bấm **Register and log in**
4. lưu tài khoản vào `output/` (và PostgreSQL nếu bật `--db`)

### Tham số CLI

| Tham số | Mặc định | Ý nghĩa |
|---|---|---|
| `--count N` | `5` | số tài khoản cần tạo |
| `--parallel N` | `1` | mở N cửa sổ song song (mỗi cửa sổ có solver riêng, chạy độc lập) |
| `--delay ms` | `15000` | nghỉ giữa 2 tài khoản |
| `--jitter ms` | `10000` | ngẫu nhiên cộng thêm vào delay |
| `--headless` | off | chạy ẩn (chỉ dùng cho `--dry-run`; captcha nên chạy headed để dễ debug) |
| `--password P` | random 12 ký tự | mật khẩu dùng chung cho mọi tài khoản |
| `--provider P` | `inboxkitten` | `inboxkitten` / `mailtm` / `guerrillamail` / `stdin` |
| `--domain D` | – | domain cụ thể của mail.tm |
| `--ikdomain D` | `inboxkitten.com` | domain dùng cho inboxkitten |
| `--out DIR` | `output` | thư mục lưu kết quả |
| `--db` | off | bật lưu PostgreSQL |
| `--db-url URL` | env `DATABASE_URL` | connection string |
| `--db-table T` | `vsphone_pool` | tên bảng (tự tạo nếu chưa có) |
| `--manual` | off | tắt solver, tự kéo slider tay |
| `--no-auto-captcha` | off | alias của `--manual` |
| `--pow-delay ms` | `6000` | chờ POW/risk engine trước khi kéo slider |
| `--save-debug` | off | ghi `debug-back-N.png` / `debug-shadow-N.png` mỗi lần giải |
| `--debug` | off | log thêm ảnh captcha bắt được từ network |
| `--captcha-timeout ms` | `300000` | chờ `smsSend` tối đa (auto hoặc thủ công) |
| `--mail-timeout ms` | `180000` | chờ email có mã |
| `--dry-run` | off | chỉ gọi `checkEmail`, không đăng ký |
| `--simulate` | off | không gọi website, chỉ test ghi file + DB |
| `--keep-open` | off | giữ trình duyệt mở khi xong |

Cấu hình chi tiết nằm trong `config.json`.

## Chạy song song (nhiều solver cùng lúc)

```bash
npm start -- --count 20 --parallel 4
```

Mở **4 cửa sổ Chromium**, mỗi cửa sổ có popup slider + solver riêng, chạy hoàn toàn độc lập.
Lưu ý: VSPhone rate-limit theo IP nên tăng `--delay` khi `--parallel` lớn.

## Mailbox (tempmail)

* `inboxkitten` (mặc định): `inboxkitten.com` — không cần đăng ký, tự sinh local part, đọc mail qua
  `GET /api/v1/mail/list?recipient=<local>` + `/getHtml?region=&key=`.
* `mailtm`: hộp thư tạm qua `api.mail.tm`.
* `guerrillamail`: provider dự phòng, dùng khi domain kia bị VSPhone chặn.
* `cfmail`: mail tự host qua Cloudflare Email Worker — tự sinh `local@<domain>` rồi nghe hub
  WebSocket để nhận mail (mặc định `hquaml.de5.net`). Cấu hình `CF_MAIL_WS_URL` /
  `CF_MAIL_DOMAIN` hoặc `mailbox.cfmailWsUrl` / `mailbox.domain` trong `config.json`:

```bash
node src/index.js --count 1 --provider cfmail --domain hquaml.de5.net
```

* `stdin`: tự nhập mã trong terminal — dùng khi bạn tự tạo email:

```bash
node src/index.js --count 1 --provider stdin
```

Tool tự failover qua các provider trong `config.json` → `mailbox.providers`.

## Output

`output/accounts.txt` – **định dạng `mail|mk`**, mỗi tài khoản 1 dòng:

```
14rhnzfbg5jsrj@inboxkitten.com|iFd8RhH%Uy3H
1rys0by8b19wuj@inboxkitten.com|5Jy8veK#o9pu
```

`output/accounts.csv` – thêm `token`, `userId`, `createdAt`.
`output/accounts.json` – bản đầy đủ.

`token` là JWT của web VSPhone, dùng để gọi API (`Header: Token: <token>`) — ví dụ lấy danh sách cloud phone:

```bash
curl -H "Token: <token>" -H "userId: <userId>" \
  https://api.vsphone.com/vsphone/api/userEquipment/list
```

## PostgreSQL

Bật bằng `--db` + `--db-url` (hoặc đặt env `DATABASE_URL`, hoặc `database.enabled` trong `config.json`).
Bảng tự tạo nếu chưa có, `email` là UNIQUE và insert trùng sẽ UPDATE:

```sql
CREATE TABLE IF NOT EXISTS vsphone_pool (
  id         BIGSERIAL PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  password   TEXT,
  token      TEXT,
  user_id    BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Bảng riêng cho /buff (tự tạo khi server khởi động).
CREATE TABLE IF NOT EXISTS vsphone_buff (
  id         BIGSERIAL PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  password   TEXT,
  token      TEXT,
  user_id    BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS vsphone_buff_use (
  id          BIGSERIAL PRIMARY KEY,
  account_id  BIGINT NOT NULL,
  invite_code TEXT NOT NULL,
  used_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, invite_code)
);
```

```bash
psql -d vsphone -c "SELECT id,email,user_id FROM vsphone_pool ORDER BY id DESC;"
psql -d vsphone -c "SELECT id,email,created_at FROM vsphone_buff ORDER BY created_at ASC;"
```

## Rate-limit

VSPhone trả `{"code":1014,"msg":"Your operations are too frequent"}` khi gọi `checkEmail`/`smsSend` dồn quá nhanh.
Tool tự backoff (60s → 120s → 180s, tối đa 5 lần) và báo log `[rate-limit] ...`. Nếu vẫn bị chặn, tăng `--delay`.

## Captcha solver (port từ `vlolhaha/vmos`)

`src/aliyun-captcha.js` là bản port CommonJS + Playwright của `lib/aliyun-captcha.js` trong repo vmos.

| Thành phần | Việc |
|---|---|
| `attachImageCollector(page, buffers)` | bắt response `back.png` / `shadow.png`, lưu buffer + timestamp |
| `waitForCaptchaImages` | chờ ảnh từ network, fallback đọc `data:` URL của `#aliyunCaptcha-img` / `#aliyunCaptcha-puzzle` |
| `analyzePiece` | `sharp` → alpha mask + bbox của mảnh ghép |
| `detectGap` | trượt mask mảnh ghép trên ảnh nền, chấm điểm `(độ sáng trong − ngoài) − 1.2·std − 0.3·saturation` |
| `findSlider` | lấy toạ độ slider, `trackWidth`, `imgWidth`, `puzzleWidth` từ DOM |
| `solveAliyunPuzzle` | chờ POW → tính offset → nghịch đảo hàm phi tuyến Aliyun → replay trajectory → check kết quả → refresh/thử lại |

Hàm phi tuyến Aliyun (`k = trackWidth/12`):

```text
pieceLeft = d * (d + k) / (maxD + k)
→ d = (-k + sqrt(k² + 4·pieceTarget·(maxD + k))) / 2
```

Hàm thuần (mask, gap, trajectory) có test bằng ảnh tổng hợp: `node test/solver.test.js`.

## Lưu ý

* Mỗi lần chạy để lại email/mật khẩu trong `output/` (đã gitignore) — đừng commit lên repo, cũng đừng paste vào chat.
* Mỗi email chỉ nhận được **mã 6 số** và server giới hạn ~10 lần thử sai (`Verification code incorrect, N attempts remaining`).
* Captcha phụ thuộc Aliyun risk engine — IP bị đánh dấu có thể phải thử lại nhiều lần hoặc rơi về kéo tay.

## Test nhanh

```bash
npm test                                            # pickcode + solver geometry
node test/solver.test.js                            # chỉ test solver (ảnh tổng hợp)
node src/index.js --count 1 --dry-run --headless    # test ket noi + mailbox
node src/index.js --count 2 --simulate --provider inboxkitten --db --db-url "postgres://..."  # test file + DB
```
