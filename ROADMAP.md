# Anvil Router — Roadmap (đến v1.0)

Lộ trình phát triển **Anvil Router** từ v0.1 đến **v1.0** theo triết lý: **nhanh, siêu nhẹ, không phụ thuộc nặng, dễ dùng ngay sau 1 lệnh** — biến Anvil Router thành lớp điều phối (routing), bảo vệ dữ liệu (DLP) và kiểm duyệt chéo (cross-review) chuẩn mực cho mọi AI IDE & CLI.

---

## 1. Kim chỉ nam & Bất biến kiến trúc (Non-Negotiable Invariants)

Mọi tính năng từ nay đến v1.0 **bắt buộc** giữ nguyên 3 nguyên tắc cốt lõi:

- **Nhanh (`<20ms` router overhead):** Toàn bộ bước scan DLP, chấm điểm route, kiểm tra policy và đọc cache phải chạy cục bộ dưới 20ms; probe quota/local LLM chạy bất đồng bộ có cache, không chặn lúc khởi động.
- **Nhẹ (**0 npm dependencies**):** Thuần Node.js 18+ ESM (`node:*` built-ins + `fetch`), lưu trạng thái bằng file phẳng JSON/JSONL trong `~/.anvil-router/`, **không** cần daemon chạy nền bắt buộc hay database ngoài.
- **Dễ dùng (1-command UX):** Cài đặt 1 lệnh (`--dry-run` mặc định), có giá trị trong 60 giây mà không cần cấu hình phức tạp; mặc định an toàn (`read-only` + `dlpMode: redact`), điều khiển trực quan qua MCP App UI (`open_anvil_router`) và CLI.

---

## 2. Lộ trình đến v1.0

### Milestone 1: `v0.3` — Hardening & Zero-Waste Core
*Mục tiêu: Vá triệt để các điểm cứng về bảo mật/ổn định, sau đó nối các tín hiệu quota/health/cache có sẵn để tiết kiệm 50–90% token & quota ngay lập tức.*

#### A. Bảo mật & Ổn định nền tảng (Hardening First)
- [x] **Cô lập `anvil_router_app_action` cho MCP App UI** (`bin/mcp-server.mjs`, ~25 LOC, `<1ms`): Chặn các MCP client thông thường (không phải MCP App UI) gọi trực tiếp tool nội bộ để đổi cấu hình `writeMode`/`dlpMode`.
- [x] **Sửa đường dẫn hook tuyệt đối `${PLUGIN_ROOT}/bin/hooks.mjs`** (`hooks.json`, ~5 LOC): Đảm bảo `PreToolUse` / `PreInvocation` chạy ổn định bất kể thư mục làm việc hiện tại (`cwd`).
- [x] **Sửa lỗi thay thế theo offset nhóm bắt (capture-group) trong DLP** (`src/dlp.mjs`, ~20 LOC, `<1ms`): Thay thế chính xác vị trí secret trong `DB_URL_SECRET`, `AUTH_HEADER`, `ENV_SECRET` thay vì `fullMatch.replace(secretVal, ph)` (tránh thay nhầm chuỗi trùng lặp).
- [x] **Ghi file nguyên tử (Atomic writes)** (`src/config.mjs`, `src/health.mjs`, ~30 LOC, `<1ms`): Ghi ra file tạm rồi `renameSync` cho `config.json` và `health.json`, tránh hỏng file khi nhiều IDE gọi đồng thời.
- [x] **Đồng bộ phiên bản & hiển thị plugin backend trong `doctor`/`status`** (`bin/cli.mjs`, `bin/mcp-server.mjs`, ~25 LOC): Thống nhất version từ `package.json` và liệt kê đầy đủ backend plugin tuỳ biến.

#### B. Điều phối thông minh & Tiết kiệm Token/Quota
- [x] **Quota-, Complexity- & Bandit-Aware Auto-Routing** (`src/router.mjs`, `src/backends.mjs`, ~120 LOC, `<2ms`)
  - *Cơ chế:* Nối `reserveGuard`/`reservePercent`, live quota từ `src/quota.mjs`, `health.successRate()`, và header `Retry-After` (`resetAt`) vào `selectCandidates()`; kết hợp bộ chấm độ phức tạp prompt (deterministic, không ML) + Beta Thompson Sampler nhẹ (~60 LOC) theo `(taskClass, backendId)`.
  - *Kết quả:* Chủ động hạ tải trước khi chạm 429/hết quota và tự tối ưu backend theo từng repo.
- [x] **Prompt-Cache Affinity (Sticky Prefix Routing)** (`src/router.mjs`, `~/.anvil-router/cache/affinity.json`, ~60 LOC, `<1ms`)
  - *Cơ chế:* Ghim tiền tố prompt/workspace (SHA-256) vào cùng một backend khoẻ mạnh theo TTL, chỉ phá ghim khi failover.
  - *Kết quả:* Giữ ấm KV/prompt cache của nhà cung cấp, giảm 50–90% chi phí input token và độ trễ TTFT.
- [x] **ACI Diff Compactor + Git-Tree Local Response Cache** (`src/aci.mjs`, `src/router.mjs`, ~130 LOC, `<5ms`)
  - *Cơ chế:* Thay lát cắt thô 40k ký tự trong `crossReview()` bằng bộ nén diff ưu tiên hunk quan trọng (bỏ lockfile/snapshot trước, giữ tiêu đề symbol, dọn ANSI/stderr); cache kết quả read-only theo `SHA-256(normalizedPrompt, gitDiffHash, tier)`.
  - *Kết quả:* Review diff lớn chính xác hơn và trả kết quả tức thì (0 token) khi diff không đổi.
- [x] **Bidirectional Reversible DLP Vault & Inbound Guard** (`src/dlp.mjs`, `bin/hooks.mjs`, `hooks.json`, ~110 LOC, `<3ms`)
  - *Cơ chế:* Giữ bảng ánh xạ secret tạm thời trong RAM mã hoá AES-256-GCM (`node:crypto`, xoá sạch khi thoát tiến trình) để khôi phục cục bộ khi cần; bổ sung hook `PostToolUse` quét secret rò rỉ và dấu hiệu prompt-injection ở chiều dữ liệu trả về.
  - *Kết quả:* Bảo vệ 2 chiều (cả prompt đi ra lẫn output đi vào) mà không làm vỡ cú pháp code.
- [x] **Usage & Savings Telemetry** (`src/router.mjs`, `app/panel.html`, ~90 LOC, `<1ms`)
  - *Cơ chế:* Lưu `res.usage` (đã có sẵn từ `src/backends.mjs`), ước tính chi phí USD, tỷ lệ cache hit và số lần tiết kiệm quota vào `ledger.jsonl`; hiển thị trực tiếp trên MCP App UI (`open_anvil_router`).
  - *Kết quả:* Người dùng thấy rõ mức tiêu thụ và phần quota tiết kiệm được theo thời gian thực.

---

### Milestone 2: `v0.5` — Safe Autonomy & Governance
*Mục tiêu: Biến `writeMode` và `cross_review` thành quy trình tự chủ an toàn, có kiểm soát bằng chính sách cấp repo và cơ chế quay lui tức thì.*

- [ ] **Repo-Level Policy-as-Code & Hook Integrity Monitor** (`src/policy.mjs`, `bin/hooks.mjs`, `src/router.mjs`, ~150 LOC, `<3ms`)
  - *Cơ chế:* Đọc `.anvil-policy.json` trong repo (`denyPaths`, `localOnlyPaths` như `auth/**`, `denyCommands`, `requireReviewPaths`), tự động nạp luật review từ `.cursor/BUGBOT.md` / `AGENTS.md` vào `cross_review`, và kiểm tra dấu vân tay SHA-256 của cấu hình hook với `~/.anvil-router/trusted-hooks.json`.
  - *Kết quả:* Chính sách bảo mật thực thi bằng code (không phụ thuộc prompt) và chặn tấn công chuỗi cung ứng qua `git pull`.
- [ ] **Read-Only Sidekick Fan-Out & Tiered Consensus Cross-Review** (`src/router.mjs`, `bin/mcp-server.mjs`, ~170 LOC, `<2ms` orchestration)
  - *Cơ chế:* Giữ ghi file đơn luồng (single-threaded) nhưng bổ sung tool `sidekick_fanout` chạy song song 2–3 truy vấn chỉ-đọc (`Promise.allSettled`) theo vai trò (`explorer`, `oracle`, `reviewer`); nâng cấp `cross_review` thêm `mode: "consensus"` (2 vendor khác tác giả review song song theo JSON chuẩn, chỉ gọi vendor thứ 3 phân xử khi bất đồng ở mức Critical/High).
  - *Kết quả:* Đọc/phân tích nhanh gấp nhiều lần và loại bỏ thiên lệch tự chấm của một model đơn lẻ.
- [ ] **Git-Backed Checkpoints, Worktree Isolation & Backpressure Loop** (`src/git-safety.mjs`, `src/router.mjs`, `bin/mcp-server.mjs`, ~220 LOC, `<15ms` git op)
  - *Cơ chế:* Tự động tạo snapshot `git stash create` trước mọi tác vụ ghi (kèm tool `anvil_rewind` quay lui 1 bước); hỗ trợ `isolation: "worktree"` (`git worktree add/remove` trả diff sạch trước khi merge); và tuỳ chọn vòng lặp không trạng thái `loop: { verifyCmd, maxIter }` chỉ nạp `git diff` + lỗi `verifyCmd` đã nén cho tới khi pass test.
  - *Kết quả:* Bật `writeMode` an tâm trên mọi IDE — sai có thể quay lui tức thì, không làm bẩn nhánh làm việc.

---

### Milestone 3: `v1.0` — Universal Lazy MCP Gateway & Kernel Safety
*Mục tiêu: Giải quyết bài toán tốn RAM/token khi chạy nhiều MCP server trên 5 IDE và nâng mức cách ly lên tầng hệ điều hành.*

- [ ] **Opt-in Lazy MCP Multiplexer & Progressive Tool Search** (`src/mcp-proxy.mjs`, `src/ide-discovery.mjs`, `bin/mcp-server.mjs`, ~260 LOC, `<3ms` lookup)
  - *Cơ chế:* Nâng cấp `ide-discovery.mjs` thành stdio MCP proxy tuỳ chọn chỉ phơi bày 3 meta-tool (`search_tools`, `describe_tool`, `call_tool`) dựa trên chỉ mục manifest cache cục bộ (BM25/trigram thuần JS); chỉ `spawn` MCP server con khi được gọi lần đầu và tự thu hồi sau thời gian rảnh (idle reaping).
  - *Kết quả:* Giảm 85–95% token schema ban đầu của ngữ cảnh và xoá tình trạng ngốn RAM khi mở nhiều IDE.
- [ ] **OS-Kernel Sandboxing & OS Keychain Secrets** (`src/sandbox.mjs`, `src/backends.mjs`, ~150 LOC, `<5ms`)
  - *Cơ chế:* Bọc tiến trình CLI backend bằng `/usr/bin/sandbox-exec` (Seatbelt trên macOS) hoặc `bwrap` (Linux nếu có) để khoá quyền ghi ngoài workspace và chặn mạng ở tầng kernel cho chế độ `read-only`/`local-only`; đọc BYOK API key qua macOS `security` / Linux `secret-tool` (fallback về biến môi trường).
  - *Kết quả:* Cách ly vật lý thay vì chỉ dựa vào cờ lệnh, không còn API key dạng văn bản thuần trong file cấu hình.
- [ ] **Async Background Dispatch & Composable Statusline Feed** (`src/quota.mjs`, `bin/cli.mjs`, `bin/mcp-server.mjs`, ~120 LOC, `<10ms`)
  - *Cơ chế:* Hỗ trợ chạy nền không chặn (`async: true` → `task_status`/`task_result`, lưu trong `~/.anvil-router/tasks.json`) cho tác vụ model lớn kéo dài; xuất lệnh `anvil status --oneline` tái sử dụng `formatStatusLine()` đọc từ cache trong `<10ms` cho tmux/shell/IDE status bar.
  - *Kết quả:* Không bị treo phiên chat khi chạy tác vụ nặng và luôn thấy trạng thái quota/backend trên thanh trạng thái.

---

## 3. Chủ động loại trừ / Hoãn lại (Deferred / Out of Scope)

Để Anvil Router luôn gọn, nhanh và không phình thành bloatware, các hạng mục sau **không** nằm trong phạm vi đến v1.0:

- **Daemon HTTP/OpenAPI/ACP chạy nền, ML router/vector cache, file-edit proxy (Hashline), và hệ thống quản lý Task-DAG/Session-Tree riêng** — phá vỡ nguyên tắc 0-dep, `<20ms`, không daemon hoặc chồng lấn trực tiếp với trình soạn thảo/quản lý phiên của IDE chủ.
- **Headless CI (`anvil exec --json`), Git pre-commit hook tổng quát, offline Shadow Replay (`anvil replay`) và Merkle repo-skeleton packing** — chỉ xem xét sau khi v1.0 ổn định hoàn toàn.
