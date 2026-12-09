# 童装检验与放行台

本地模拟的成衣质量和仓储记录。所有物料、批号、检验项目、实验室、测量和阈值均为合成示例，不能用作实际国标合规判断。本工具不连接实验室或真实仓库。

- Node.js 22.23.4，锁定 Rollup 3.29.5、Playwright Core 1.56.0。
- `npm start`：在 http://127.0.0.1:4173 打开批次总览。可用 `?mode=full` 打开等价整包入口。
- `npm test`：运行质量、仓储、恢复及 HTTP 业务测试。
- `npm run build`：生成两个构建、分包清单和各资源大小。
- `npm run acceptance`：启动真实 Chromium，以冷缓存、400 像素和约 640 Kib/s 模拟下行比较两条完整业务链。浏览器路径默认 /ms-playwright/chromium-1194/chrome-linux/chrome，可通过 CHROMIUM_EXECUTABLE 指定预装程序。
- `npm run acceptance:004`：练习 004 的真实 Chromium 链路，用合成连续编号（如 G-101 的 1–120 号）核对分段检验、部分放行、分段交接、返工补发与历史凭证；并断言冷开库存页及“进入库存至交接表可操作”窗口的脚本总量不超过 13 KiB、视口恒为 400 像素且无横向溢出。

档案默认存入 `var/desk.json`；可用 TEXTILE_FILE 指定独立文件。一个本地服务进程负责一份档案。默认模拟角色魏工（检验）、韩工（处置）、林工（仓储）、程工（生产）仅供本地演示。

## 分段编号（练习 004）

同一成衣批的附件装配质量可按箱段对应到批内合成连续编号（1..quantity，界面写作 `起–止`）。生产员（程工）先登记实际检测覆盖的连续编号段；魏工可对同一成衣项目（如 `pull` 附件拉力）按编号段收录多版报告，段报告优先于整批报告，旧版随凭证冻结。韩工对单个编号段签发**分段处置单**（`released`/`held`），放行要求该段全部应检项目通过且指纹与当前证据一致；已交接编号不允许再进入新签范围。程工登记返工单（含实际返工编号段、件数与对应暂扣版本），返工段收到新报告后可重新核验并签发新版分段放行。

林工在库存页的“分段编号交接”表单按编号段办理交接：数量由段内件数推导，编号段必须属于所选分段放行单范围，且与本批全部历史交接段互不相交——一件成衣最多出现在一张交接单。分段交接表单所在的 `stock-segment` 分包仅在存在分段放行时按需加载。分段凭证与整批凭证一样冻结当时证据，可按版本下载；后续新报告不改写旧凭证。

## 办理

登记成衣批时必须提供款式所需的全部部件及物料批号。物料报告可同时用于引用该物料的不同成衣批。一个样品、一个检验项目可以有多版报告，最新版本参与当前判断；迟来的旧版归档。同版的不同内容拒收。每项报告须使用模拟目录规定的单位与方法。

全部应检项目通过后可签发放行单；主管也可明确暂扣。凭证冻结当时所用证据并可按原版本下载。新报告可能使现有放行需要复核；此时仍能查看旧凭证，库存不得再出库。当前确认必须基于操作者看到的报告集合和处置版次。

每次出库有全局不重复的交接单、交接方、数量及所依据的处置单；只能从实际剩余数量和当前放行余额中办理。物料追查同时展示使用批次、当前库存和已经发生的流向。重复办理使用相同的操作者、请求号和业务输入取得原回执。已签凭证及出库记录不随更正重写。

## 公开 HTTP

- GET /api/catalog、/api/dashboard：模拟目录及总览。
- POST /api/batches：actor、request、id、style、manufactured、quantity 和 parts（role、lot、supplier）。
- GET /api/batches/G-101：检验矩阵、处置历史和库存。
- POST /api/reports：actor、request、target（material 或 garment）、lot、code、method、unit、value、revision、document、laboratory、tested、note；成衣段报告可加 `range: {start,end}`（批内连续编号闭区间），同段同项目按 revision 取最新。
- GET /api/reports?target=material&lot=CT-21&code=metals：报告历史。
- POST /api/batches/G-101/decision：actor、request、expectedVersion、fingerprint、outcome（released 或 held）、note。
- GET /api/batches/G-101/certificate?version=1；加 download=1 可下载原凭证。/compare?before=1&after=2 比较新旧。
- GET /api/batches/G-101/stock；POST /api/batches/G-101/ship 提交 actor、request、reference、destination、quantity、expectedRemaining、decision、fingerprint。分段交接改提 `ranges: [{start,end}]`、`quantity`（须等于段内件数）、`segmentDecision`、`segmentFingerprint`，不再需要整批 decision/fingerprint。
- GET /api/batches/G-101/segments：覆盖记录、分段处置、返工单、分段报告、编号占用与当前可依据放行。
- GET /api/batches/G-101/segment-evaluate?start=1&end=60：即时核验编号段证据与指纹。
- GET /api/batches/G-101/segment-certificate?version=1；加 download=1 下载冻结的分段凭证。
- POST /api/batches/G-101/coverage：actor 为 sheng（生产）、request、`range`、note。
- POST /api/batches/G-101/segment-decision：actor 为 han、request、expectedVersion、fingerprint、outcome、`range`、note。
- POST /api/batches/G-101/rework：actor 为 sheng、request、id（返工单号）、`range`、note。
- GET /api/trace/CT-21；/api/trace/CT-21/export 下载同一追查范围。

数量均为件，日期使用 YYYY-MM-DD。错误回复提供 code、message 和可选 detail。
