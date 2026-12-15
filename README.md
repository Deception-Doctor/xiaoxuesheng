# 小学生（红领巾游戏机）

面向小学 1–6 年级的轻量级学习游戏机 App 与后台系统，内置「单词消消乐」「记忆翻牌」「口算大冒险」等小游戏，支持好友系统、1v1 实时同题对战与网页端词库管理。

## 目录结构

- `server/`：Node.js (Fastify + sql.js SQLite) 后端服务、Docker 部署配置与网页端管理后台
  - `server.js`：REST API、SSE 实时对战推送与静态资源路由
  - `db.js` & `seed_grades.js`：SQLite 初始化及小学一至六年级核心词库（600+ 词）
  - `services/levelGenerator.js`：基于随机种子的单词配对关卡生成器（防同词相邻）
  - `public/admin.html`：网页端管理员后台（词库维护、批量导入、成绩与错题统计）
  - `public/preview.html`：Chrome 手机模式预览页面
- `android/`：Android 原生 WebView 壳工程与 `build_apk.sh` 打包脚本

## 快速部署（Docker）

```bash
cd server
ADMIN_PASSWORD=你的强密码 docker compose up -d --build
```

默认监听宿主机 `8089` 端口：
- 管理员后台：`http://<服务器IP>:8089/admin`
- 手机模式预览：`http://<服务器IP>:8089/preview`

彻底卸载（不留残留）：
```bash
cd server && docker compose down --rmi local -v
```

## 构建 Android APK

将 `android/` 目录传入带有 JDK 17 的构建环境执行 `bash build_apk.sh`（自动拉取最小 Android SDK build-tools 并编译签名）。
