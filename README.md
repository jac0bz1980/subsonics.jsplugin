# Songloft Subsonic 插件 （本插件完全由AI生成）

将 Songloft 音乐库通过 **Subsonic 协议**开放给第三方客户端。安装本插件后，可以在手机上使用
[音流](https://musictogether.cc/)、DSub、play:Sub、Substreamer 等任意 Subsonic 客户端，
直接浏览和播放 Songloft 曲库——专辑、艺术家、歌单、封面、歌词一应俱全。

## 功能特性

- 🎵 **完整曲库浏览** —— 专辑 / 艺术家 / 歌单 / 全库搜索
- 📝 **歌单管理** —— 在客户端直接创建、重命名歌单，添加 / 删除歌曲
- 🖼 **封面与歌词** —— 封面、歌词通过服务端获取
- ⚙️ **网页设置台** —— Songloft 首页下方点插件入口即可进入，可视化设置账号、一键复制服务器地址
- 🔐 **双通道认证** —— 播放客户端走 Subsonic `u/p/t/s` 令牌鉴权；设置页由 Songloft 登录态（JWT）保护

## 环境要求

- Songloft 宿主（需支持 JavaScript 插件机制的版本）
- Songloft 曲库已扫描完成（插件依赖宿主的歌曲与歌单数据）
- 播放客户端：任意支持 Subsonic 协议的应用（音流、DSub、play:Sub 等）
- 同一局域网或可达的网络环境

### 安装插件

通过songloft设置——扩展界面上传本插件压缩包进行安装。