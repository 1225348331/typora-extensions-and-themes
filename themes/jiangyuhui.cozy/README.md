# cozy

A quiet light Markdown workspace with JetBrains Mono, clean file-tree styling and crisp yellow, blue and red syntax colors.

## Features

- 14px body and code text with an 840px content width.
- JetBrains Mono for Latin text and Cozy Sans SC for Chinese.
- Fixed code-window chrome with SVG traffic-light dots and a language label.
- Light file tree with subtle hierarchy guides and a blue selected state.
- Matching tables, blockquotes, task lists, search controls and print styles.

## Package

- `typora-extension.json` — extension manifest.
- `themes/cozy/theme.toml` — typography, layout, component and application colors.
- `themes/cozy/theme.css` — decorative code-window and heading rules.
- `themes/cozy/cozy-code.json` — light syntax palette.
- `themes/cozy/fonts/` — bundled fonts and their licenses.
- `cover.webp` — 1250 × 1000 store cover.
- `screenshot.webp` — 1760 × 1100 theme screenshot.

## Font credits

### JetBrains Mono

Copyright 2020 The JetBrains Mono Project Authors. Licensed under the SIL Open Font License 1.1. The bundled Light, Regular and SemiBold files are unmodified. See `themes/cozy/fonts/JetBrainsMono-OFL.txt` and <https://github.com/JetBrains/JetBrainsMono>.

### Cozy Sans SC

Cozy Sans SC is a renamed, subsetted build of **Noto Sans SC**, licensed under the SIL Open Font License 1.1. The Light, Regular and SemiBold subsets contain 7,418 Latin, punctuation and GB2312 characters to keep the package below the store's size limit. Characters outside the subset fall back to Noto Sans CJK SC, Microsoft YaHei or the system sans-serif font. See `themes/cozy/fonts/NotoSansSC-OFL.txt` and <https://fonts.google.com/noto/specimen/Noto+Sans+SC>.

The publish package intentionally does not bundle Alibaba PuHuiTi. Its public license statements restrict unauthorized uploading and redistribution of the font files.

## Submitting

Copy `jiangyuhui.cozy/` into the `themes/` directory of a fork of <https://github.com/typora/typora-extensions>, then run `npm run validate` before opening a pull request. Increment `version` in both `typora-extension.json` and `theme.toml` for subsequent releases.

## License

Theme configuration and CSS are available under the MIT License in `LICENSE`. Bundled fonts retain their own OFL licenses.
