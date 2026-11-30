# 第三方组件声明

本项目在 `app/vendor/` 下随包分发了若干第三方组件。它们各自的许可证如下，原始许可证文件一并保留在对应目录中。

## PDF.js

- 位置：`app/vendor/pdfjs/`
- 版本：3.11.174
- 许可证：Apache License 2.0（见 `app/vendor/pdfjs/LICENSE`）
- 用途：在浏览器内解析 PDF、提取文字层、把页面渲染成图片
- 说明：本项目对 PDF.js 未做修改，按原样分发

## PDF.js 附带的标准字体

- 位置：`app/vendor/pdfjs/standard_fonts/`
- 许可证：见 `LICENSE_FOXIT`、`LICENSE_LIBERATION`
- 用途：PDF 内嵌标准字体缺失时的替换字体

## PDF.js 的 CMap 数据

- 位置：`app/vendor/pdfjs/cmaps/`
- 许可证：见 `app/vendor/pdfjs/cmaps/LICENSE`
- 用途：中日韩字符编码映射

## 字体

界面截图与合成样例中使用的字体为操作系统自带字体（微软雅黑等），未随仓库分发。

---

## 本项目自身代码的许可

**尚未指定。** 仓库目前没有顶层 `LICENSE` 文件，因此在补充之前，本项目代码不构成"开源"——外部使用者没有得到授权。

待定（二选一）：

- **Apache-2.0**：与 PDF.js 一致，含专利授权条款，适合后续商用与院内分发；
- **MIT**：最短、最宽松，适合以传播为主。

选定后需要在仓库根目录放 `LICENSE`，并在 `README.md` 里写明。
