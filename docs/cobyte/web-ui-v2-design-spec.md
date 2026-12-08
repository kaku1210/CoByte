# CoByte V2 Client UI Visual, Spatial Topology & Cross-Surface Architecture Specification

> **Status**: Finalized & Locked by Maintainer Sign-Off (2026-12-08) · Branch: `feat/web-ui-v2`
> **Companion Chinese Specification**: [web-ui-v2-design-spec.zh-CN.md](./web-ui-v2-design-spec.zh-CN.md)
> **OpenSpec Change Package**: [openspec/changes/cobyte-web-ui-v2/](../../openspec/changes/cobyte-web-ui-v2/)

> [!IMPORTANT]
> This specification is the authoritative visual, spatial, and interaction contract (Single Source of Truth) for `feat/web-ui-v2` across Web, Electron Desktop (`macOS` & `Windows 11`), and Mobile Remote surfaces. Implementing agents MUST NOT regress to legacy `1px` gray/black bordered boxes, full-width gray tab troughs, badge-cluttered session rows, or hardcoded external sidebars outside the unified dock tree.

---

## 1. Aesthetic Constitution & Generational Positioning

### 1.1 Spatial Topology Leap — "Equal-Citizen Unified Workspace"

- **Eliminate V1's 4-layer nested container silos**: V2 abolishes the rigid V1 wrapper hierarchy (outer `Sidebar.tsx` → `DockviewAdapter.tsx` → embedded `RightPanelTabs.tsx` → bottom `ThreadTerminalDrawer.tsx`).
- **100% Equal-Citizen Nodes**: Every parallel AI session (`session:<threadId>`) and every workspace utility — **`Session Directory` (`session-directory`), `Terminal` (`terminal`), `Diff` (`diff`), `Preview` (`preview`), `Project Files` (`files`), `Settings` (`settings`), and `Plugin Panel` (`plugin-dock`)** — lives as an equal first-class node inside a single recursive binary split tree (`DockSplitNode | DockGroupNode`) paired with a frameless floating window layer (`floats[]`).
- **Multi-Agent Spatial Monitoring**: Users can view and drive 4 or more live AI sessions simultaneously on one canvas (for example: left column stacked vertically with `Session Directory + Terminal`, right side split into three parallel session columns where one column hinge-merges 2 sessions, plus a torn-off frameless floating session window).

### 1.2 Material & Boundary Constitution — "Still as Paper, Fluid as Glass"

- **Static State (99% reading & coding time — "Still as Paper")**:
  - All docked panes sit flush inside **one unified rounded canvas container (`border-radius: 14px–18px`)** with **`0px` inter-pane gap and `0px` solid border lines**.
  - Adjacent columns separate naturally solely through **`2%–4%` paper/mica color-temperature, luminance, or light-transmission steps** (`tone-0` through `tone-3`). Even a 4–5 pane split reads as a single calm editorial sheet rather than fragmented IDE boxes.
- **Dynamic State (active drag gesture — "Fluid as Glass")**:
  - Pressing and dragging beyond `5px` triggers the **Smart Breathing Seam**: all docked panel groups smoothly retract to open a **`7px` gap**, round into **`13px` independent frosted-glass cards** with subtle top specular edges, and reveal the underlying ambient tint plus a pure-gradient **`2.5px` magnetic guide rail**.
  - Releasing the pointer settles all panes back into a zero-seam unified sheet within **`180ms`** (`cubic-bezier(0.2, 0.8, 0.2, 1)`).

### 1.3 Three Anti-Cheapness Iron Laws

1. **Zero Colored Cartoon Emoji as UI Icons**: All UI controls and panel headers MUST use `1.65px` uniform-stroke monochrome linear vector icons (SF Symbols / Lucide geometry).
2. **Zero Duplicate Traffic Lights & Zero Matryoshka Card Nesting**: Only one native window control cluster exists at the top-left of the desktop window. Conversation timelines use editorial direct-on-paper typography: user prompts render as soft tinted capsules (`--ask-bg`), assistant responses print directly onto the paper/mica surface without bubble cards, and code blocks render as borderless subtly elevated strips (`--code-bg` + `0.5px` hairline ring `--aux-line`).
3. **Zero Continuous GPU-Pegging Repaints**: Ambient color orbs and `3%–5%` frosted micro-grain MUST remain static composited layers. Moving drag rails MUST NEVER trigger real-time `backdrop-filter` per-frame resampling over scrolling or resizing regions; animations run exclusively on `transform` and `opacity` to sustain locked 144Hz/240Hz frame rates.

---

## 2. Day/Night Auto-Follow Policy & `1 Light + 3 Dark` Optical Material System

### 2.1 Day/Night Auto-Follow & Persistence Contract

| Setting Field    | Allowed Values                                                     | Default             | Behavioral Contract                                                                                                                                                                                                                                        |
| :--------------- | :----------------------------------------------------------------- | :------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `appearanceMode` | `'system' \| 'light' \| 'dark'`                                    | `'system'`          | Follows OS/host day-night state in real time via Electron `nativeTheme` and CSS `(prefers-color-scheme: dark)` (with host `:root` luminance / `data-theme` fallback). Resolves to `lightMaterial` by day and `darkMaterial` by night; manual modes lock.   |
| `lightMaterial`  | `'daylight-ice'`                                                   | `'daylight-ice'`    | **Default Light**: **Daylight Ice** (Arc × Craft translucent frosted-glass outer shell + `94%` silver specular rim + 4-tier 100% opaque cold Xuan-paper reading sheets).                                                                                   |
| `darkMaterial`   | `'obsidian-aurora' \| 'titanium-obsidian' \| 'nebula-translucent'` | `'obsidian-aurora'` | **Default Dark locked to `obsidian-aurora` (Obsidian Aurora Glass)**. Both **`titanium-obsidian` (Titanium Obsidian)** and **`nebula-translucent` (Nebula Translucent)** remain selectable under **Settings → Layout & Appearance → Dark Material Style**. |

### 2.2 Optical Principles Across the 4 Built-In Materials

#### A. Default Light: `daylight-ice` (Daylight Ice / 白昼冰晶)

- **Ambient Backdrop (Web canvas / Electron wallpaper bleed)**: Linear base `138deg` (`#FFE2CF 0% → #FFD8EC 34% → #D0E6FF 68% → #C9F7EA 100%`) with four `blur(32px)` static radial orbs — warm coral `rgba(255,130,82,0.88)`, ice cobalt `rgba(66,148,255,0.86)`, soft violet `rgba(160,114,255,0.78)`, mint cyan `rgba(40,210,170,0.82)` — plus `3%` monochrome fractal noise grain.
- **Outer Frosted Glass Frame**: `background: rgba(255, 255, 255, 0.36)` with `backdrop-filter: blur(32px) saturate(200%)` and `94%` top specular rim (`inset 0 1.5px 1px rgba(255, 255, 255, 0.94)`).
- **4-Tier 100% Opaque Reading Paper**: Ensures razor-sharp subpixel/Retina text rendering with zero background blur cost inside content panes:
  - `tone-0` (focused primary sheet): `#FFFFFF` (breathing glass `rgba(255, 255, 255, 0.90)`)
  - `tone-1`: `#F1F5FC` (breathing glass `rgba(241, 245, 252, 0.86)`)
  - `tone-2`: `#F7F9FE` (breathing glass `rgba(247, 249, 254, 0.85)`)
  - `tone-3`: `#EBF1FA` (breathing glass `rgba(235, 241, 250, 0.84)`)

#### B. Default Dark: `obsidian-aurora` (Obsidian Aurora Glass / 黑曜极光琉璃 · Tahoe Smoked Crystal)

- **Optical Architecture (Light-as-Structure & Anti-Chalkiness)**:
  - Replaces ineffective black borders/shadows on dark backgrounds with a **top-left `22%` crisp silver specular refraction rim** (`inset 1.5px 2px 2px rgba(255, 255, 255, 0.22)`).
  - **Strictly forbids harsh inverted pure-white active tab stickers**: merged active tabs render as **`10%` elevated smoked crystal pills** (`rgba(255, 255, 255, 0.10)`) crowned with a **`24%` top specular silver filament** (`inset 0 1px 0 rgba(255, 255, 255, 0.24)`).
  - Eliminates gray chalky haze by pairing high saturation (`saturate(200%)`) with a `56%` deep smoked crystal frame (`rgba(7, 10, 18, 0.56)`).
- **Ambient Deep-Sea Aurora Backdrop**: `148deg` base (`#0A0F1D 0% → #0D1528 34% → #0A1A24 68% → #140F2E 100%`) layered with abyssal cyan `rgba(0,229,182,0.62)`, royal cobalt `rgba(86,130,255,0.66)`, nebula violet `rgba(168,122,255,0.55)`, warm amber `rgba(255,176,107,0.42)`, `5%` film grain, and subtle inner bioluminescent bloom (`inset 0 0 90px rgba(110,168,255,0.05)`).
- **4-Tier `89%–93%` Micro-Translucent Obsidian Mica Sheets** (bleeding `5%–8%` warm/cool aurora temperature without sacrificing text legibility):
  - `tone-0`: `rgba(16, 20, 30, 0.92)` (breathing glass `rgba(16, 20, 30, 0.90)`)
  - `tone-1`: `rgba(13, 17, 27, 0.89)` (breathing glass `rgba(13, 17, 27, 0.86)`)
  - `tone-2`: `rgba(20, 25, 38, 0.92)` (breathing glass `rgba(20, 25, 38, 0.90)`)
  - `tone-3`: `rgba(11, 14, 22, 0.93)` (breathing glass `rgba(11, 14, 22, 0.92)`)

#### C. Optional Dark 2: `titanium-obsidian` (Titanium Obsidian / 钛金微光黑檀 · Raycast × Linear)

- **Positioning**: Zero-chroma-distraction deep-space dark titanium precision instrument for 10-hour marathon coding sessions.
- **Surfaces**: Opaque cool dark titanium sheets (`tone-0: #141519`, `tone-1: #101115`, `tone-2: #181A20`, `tone-3: #0C0D10`), brushed dark frame `rgba(11, 12, 16, 0.62)` with `15%` top silver filament, muted titanium-blue accent `#8FA7E8`, `4%` grain.

#### D. Optional Dark 3: `nebula-translucent` (Nebula Translucent / 星云流体半透 · Arc Midnight)

- **Positioning**: High-vibrancy translucent midnight glass where adjacent columns separate naturally via **light-transmission gradients (`64%–80%` opacity)**.
- **Surfaces**: `tone-0: rgba(14, 18, 31, 0.78)`, `tone-1: rgba(11, 14, 25, 0.72)`, `tone-2: rgba(21, 26, 44, 0.64)`, `tone-3: rgba(8, 11, 20, 0.80)`, nebula-violet accent `#8F7BFF`, `28%` active crystal pill specular rim.

### 2.3 Complete Material CSS Token Matrix

| CSS Custom Property        | `daylight-ice` (Default Light)                                                                                       | `obsidian-aurora` (Default Dark)                                                                                                                                    | `titanium-obsidian` (Optional Dark)                                                                              | `nebula-translucent` (Optional Dark)                                                                                      |
| :------------------------- | :------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ |
| `--ink`                    | `#161B26`                                                                                                            | `#EEF2FB`                                                                                                                                                           | `#E7E9EE`                                                                                                        | `#EEF1FC`                                                                                                                 |
| `--ink-2`                  | `rgba(22, 27, 38, 0.64)`                                                                                             | `rgba(238, 242, 251, 0.68)`                                                                                                                                         | `rgba(231, 233, 238, 0.66)`                                                                                      | `rgba(238, 241, 252, 0.68)`                                                                                               |
| `--ink-3`                  | `rgba(22, 27, 38, 0.38)`                                                                                             | `rgba(238, 242, 251, 0.40)`                                                                                                                                         | `rgba(231, 233, 238, 0.38)`                                                                                      | `rgba(238, 241, 252, 0.40)`                                                                                               |
| `--accent`                 | `#2563EB`                                                                                                            | `#7FB4FF`                                                                                                                                                           | `#8FA7E8`                                                                                                        | `#8F7BFF`                                                                                                                 |
| `--accent-soft`            | `rgba(37, 99, 235, 0.10)`                                                                                            | `rgba(127, 180, 255, 0.14)`                                                                                                                                         | `rgba(143, 167, 232, 0.12)`                                                                                      | `rgba(143, 123, 255, 0.15)`                                                                                               |
| `--ok`                     | `#16A34A`                                                                                                            | `#3FD98A`                                                                                                                                                           | `#59C98D`                                                                                                        | `#39D98A`                                                                                                                 |
| `--think`                  | `#3B82F6`                                                                                                            | `#6EA8FF`                                                                                                                                                           | `#8FA7E8`                                                                                                        | `#8F7BFF`                                                                                                                 |
| `--frame-bg`               | `rgba(255, 255, 255, 0.36)`                                                                                          | `rgba(7, 10, 18, 0.56)`                                                                                                                                             | `rgba(11, 12, 16, 0.62)`                                                                                         | `rgba(10, 13, 24, 0.42)`                                                                                                  |
| `--frame-glow`             | `inset 0 1.5px 1px rgba(255,255,255,0.94), inset 0 -1px 1px rgba(255,255,255,0.34), 0 24px 55px rgba(35,48,85,0.22)` | `inset 1.5px 2px 2px rgba(255,255,255,0.22), inset -1.5px -1.5px 2px rgba(255,255,255,0.05), inset 0 -1px 1px rgba(255,255,255,0.06), 0 30px 70px rgba(0,0,0,0.55)` | `inset 0 1px 1px rgba(255,255,255,0.15), inset 0 -1px 1px rgba(255,255,255,0.045), 0 26px 62px rgba(0,0,0,0.62)` | `inset 1px 1.5px 1px rgba(255,255,255,0.18), inset -1px -1.5px 2px rgba(255,255,255,0.05), 0 28px 66px rgba(2,4,12,0.60)` |
| `--win-main-bg`            | `#FFFFFF`                                                                                                            | `rgba(9, 12, 20, 0.72)`                                                                                                                                             | `rgba(10, 11, 14, 0.78)`                                                                                         | `rgba(10, 13, 23, 0.38)`                                                                                                  |
| `--win-main-glow`          | `0 6px 24px rgba(35,50,95,0.09)`                                                                                     | `0 8px 26px rgba(0,0,0,0.42)`                                                                                                                                       | `0 8px 26px rgba(0,0,0,0.45)`                                                                                    | `0 10px 30px rgba(0,0,0,0.35)`                                                                                            |
| `--glass-bg`               | `rgba(255, 255, 255, 0.92)`                                                                                          | `rgba(12, 16, 26, 0.86)`                                                                                                                                            | `rgba(12, 13, 17, 0.90)`                                                                                         | `rgba(13, 17, 30, 0.74)`                                                                                                  |
| `--glass-glow`             | `inset 0 1px 1px #FFFFFF, 0 18px 42px rgba(22,34,68,0.24)`                                                           | `inset 0 1px 1px rgba(255,255,255,0.16), 0 20px 44px rgba(0,0,0,0.55)`                                                                                              | `inset 0 1px 1px rgba(255,255,255,0.13), 0 20px 44px rgba(0,0,0,0.55)`                                           | `inset 0 1px 1px rgba(255,255,255,0.14), 0 22px 46px rgba(0,0,0,0.50)`                                                    |
| `--panel-sheen`            | `inset 0 1.2px 0 rgba(255,255,255,0.96), 0 6px 18px rgba(35,50,95,0.09)`                                             | `inset 0 1px 0 rgba(255,255,255,0.13), 0 6px 18px rgba(0,0,0,0.35)`                                                                                                 | `inset 0 1px 0 rgba(255,255,255,0.10), 0 6px 18px rgba(0,0,0,0.38)`                                              | `inset 0 1px 0 rgba(255,255,255,0.12), 0 6px 20px rgba(0,0,0,0.35)`                                                       |
| `--pill-glass`             | `rgba(255, 255, 255, 0.58)`                                                                                          | `rgba(255, 255, 255, 0.09)`                                                                                                                                         | `rgba(255, 255, 255, 0.08)`                                                                                      | `rgba(255, 255, 255, 0.085)`                                                                                              |
| `--hint-glass`             | `rgba(255, 255, 255, 0.50)`                                                                                          | `rgba(255, 255, 255, 0.06)`                                                                                                                                         | `rgba(255, 255, 255, 0.05)`                                                                                      | `rgba(255, 255, 255, 0.05)`                                                                                               |
| `--row-hover`              | `rgba(22, 27, 38, 0.042)`                                                                                            | `rgba(255, 255, 255, 0.055)`                                                                                                                                        | `rgba(255, 255, 255, 0.045)`                                                                                     | `rgba(255, 255, 255, 0.06)`                                                                                               |
| `--tab-strip-bg`           | `rgba(22, 27, 38, 0.048)`                                                                                            | `rgba(255, 255, 255, 0.05)`                                                                                                                                         | `rgba(255, 255, 255, 0.045)`                                                                                     | `rgba(255, 255, 255, 0.05)`                                                                                               |
| `--tab-off`                | `rgba(22, 27, 38, 0.45)`                                                                                             | `rgba(238, 242, 251, 0.42)`                                                                                                                                         | `rgba(231, 233, 238, 0.40)`                                                                                      | `rgba(238, 241, 252, 0.44)`                                                                                               |
| `--pill-on`                | `#FFFFFF`                                                                                                            | `rgba(255, 255, 255, 0.10)`                                                                                                                                         | `rgba(255, 255, 255, 0.09)`                                                                                      | `rgba(255, 255, 255, 0.12)`                                                                                               |
| `--pill-on-ink`            | `var(--ink)`                                                                                                         | `#F4F7FF`                                                                                                                                                           | `#EEF0F4`                                                                                                        | `#F6F8FF`                                                                                                                 |
| `--pill-on-glow`           | `0 2px 6px rgba(25,42,85,0.13), inset 0 1px 0 #FFFFFF`                                                               | `0 3px 9px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.24)`                                                                                                   | `0 3px 8px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.22)`                                                | `0 4px 10px rgba(0,0,0,0.55), inset 0 1px 0 rgba(255,255,255,0.28)`                                                       |
| `--ask-bg`                 | `rgba(37, 99, 235, 0.085)`                                                                                           | `rgba(127, 180, 255, 0.13)`                                                                                                                                         | `rgba(143, 167, 232, 0.11)`                                                                                      | `rgba(143, 123, 255, 0.15)`                                                                                               |
| `--ask-ink`                | `#1E3A8A`                                                                                                            | `#AECDFF`                                                                                                                                                           | `#B9C8EF`                                                                                                        | `#CFC6FF`                                                                                                                 |
| `--code-bg`                | `rgba(22, 27, 38, 0.044)`                                                                                            | `rgba(255, 255, 255, 0.045)`                                                                                                                                        | `rgba(255, 255, 255, 0.038)`                                                                                     | `rgba(255, 255, 255, 0.05)`                                                                                               |
| `--composer-bg`            | `rgba(22, 27, 38, 0.042)`                                                                                            | `rgba(255, 255, 255, 0.05)`                                                                                                                                         | `rgba(255, 255, 255, 0.045)`                                                                                     | `rgba(255, 255, 255, 0.055)`                                                                                              |
| `--code-ok` / `--code-bad` | `#15803D` / `#BE123C`                                                                                                | `#4ADE80` / `#FB7185`                                                                                                                                               | `#5BD88F` / `#F27D94`                                                                                            | `#43E08A` / `#FF8BA0`                                                                                                     |
| `--seam-glow`              | `rgba(37, 99, 235, 0.65)`                                                                                            | `rgba(127, 180, 255, 0.75)`                                                                                                                                         | `rgba(143, 167, 232, 0.70)`                                                                                      | `rgba(143, 123, 255, 0.80)`                                                                                               |
| `--dot-idle`               | `rgba(22, 27, 38, 0.28)`                                                                                             | `rgba(238, 242, 251, 0.25)`                                                                                                                                         | `rgba(231, 233, 238, 0.24)`                                                                                      | `rgba(238, 241, 252, 0.25)`                                                                                               |
| `--grain-op`               | `0.03`                                                                                                               | `0.05`                                                                                                                                                              | `0.04`                                                                                                           | `0.05`                                                                                                                    |
| `--aux-line`               | `0 0 0 0.5px rgba(22,27,38,0.08)`                                                                                    | `0 0 0 0.5px rgba(255,255,255,0.07)`                                                                                                                                | `0 0 0 0.5px rgba(255,255,255,0.06)`                                                                             | `0 0 0 0.5px rgba(255,255,255,0.08)`                                                                                      |
| `tone-0` `--pg-bg`         | `#FFFFFF`                                                                                                            | `rgba(16, 20, 30, 0.92)`                                                                                                                                            | `#141519`                                                                                                        | `rgba(14, 18, 31, 0.78)`                                                                                                  |
| `tone-1` `--pg-bg`         | `#F1F5FC`                                                                                                            | `rgba(13, 17, 27, 0.89)`                                                                                                                                            | `#101115`                                                                                                        | `rgba(11, 14, 25, 0.72)`                                                                                                  |
| `tone-2` `--pg-bg`         | `#F7F9FE`                                                                                                            | `rgba(20, 25, 38, 0.92)`                                                                                                                                            | `#181A20`                                                                                                        | `rgba(21, 26, 44, 0.64)`                                                                                                  |
| `tone-3` `--pg-bg`         | `#EBF1FA`                                                                                                            | `rgba(11, 14, 22, 0.93)`                                                                                                                                            | `#0C0D10`                                                                                                        | `rgba(8, 11, 20, 0.80)`                                                                                                   |

### 2.4 Cross-Platform Native Shell Integration & High-Refresh Performance Tiers

- **macOS Electron (`apps/desktop`)**:
  - Enable `titleBarStyle: 'hiddenInset'` and native `vibrancy: 'under-window'` on `BrowserWindow` so macOS renders OS-native ambient translucency along the outer frame while Web CSS renders the inner paper/mica sheets.
- **Windows 11 Electron (`apps/desktop`)**:
  - Enable OS-composited `backgroundMaterial: 'mica'` on the main `BrowserWindow` (near-zero GPU overhead for desktop wallpaper color bleed).
  - Reserve high-saturation CSS blur (`backdrop-filter: blur(28px–32px) saturate(190%–200%)`) strictly for torn-off floating windows (`.float-win`), the Arc slide-out drawer (`.arc-drawer`), and transient popovers — never full-window Acrylic blur.
  - Keep ClearType `font-smoothing: auto` and prioritize `Cascadia Mono` / `Cascadia Code` on Windows (`-webkit-font-smoothing: antialiased` and `SF Pro` / `SF Mono` on macOS).
- **Adaptive Glass Performance Tiers (`T0` / `T1` / `T2`)**:

| Tier   | Trigger Condition                                                      | `backdrop-filter` Budget         | Max Concurrent Glass Layers | Scope & Fallback Behavior                                                                    |
| :----- | :--------------------------------------------------------------------- | :------------------------------- | :-------------------------- | :------------------------------------------------------------------------------------------- |
| **T0** | Battery power, `prefers-reduced-transparency: reduce`, or low-tier GPU | Solid opaque mica + static grain | `0`                         | Disables CSS `backdrop-filter`; Windows 11 still enjoys zero-cost OS `mica` frame bleed.     |
| **T1** | 1080p `100%` non-Retina external displays                              | `blur(16px) saturate(140%)`      | `<= 3`                      | Enabled only on floating tear-off windows, Arc drawer, and popovers.                         |
| **T2** | Retina / HiDPI or `>= 144Hz` discrete / Apple Silicon GPU (Default)    | `blur(32px) saturate(200%)`      | `<= 4`                      | Outer frame + tear-off floats + breathing cards; moving seam rails remain pure CSS gradient. |

---

## 3. Unified Equal-Citizen Recursive Dock Tree & Trough-Free Interaction Contracts

### 3.1 Equal-Citizen Node Topology (`@cobyte/client-runtime/state/workspace-layout`)

1. **Single Recursive Split Tree Governs Everything**:
   - Extend `@cobyte/client-runtime/state/workspace-layout` (`WorkspaceDockLayoutState` V2, persisted under `cobyte:workspace-dock-layout:v2` with non-destructive V1 coexistence) so every surface shares one `DockLayoutNode` binary/n-ary split tree plus `floats[]`:
     - `session` (`id: "session:<environmentId>:<threadId>"` or draft session ref) — **N parallel AI session instances** simultaneously mounted via zero-unmount React portals;
     - `session-directory` — **Session Directory** as a first-class movable/splittable tree node;
     - `terminal` — interactive PTY terminal console;
     - `diff` — working-tree / turn diff inspector;
     - `preview` — built-in web preview canvas;
     - `files` — project workspace file explorer;
     - `settings` — consolidated 1-canvas 5-group settings surface;
     - `plugin-dock` (`plugin-dock:<pluginId>`) — first-party and third-party plugin dock panels (plus existing `quick-commands`, `workspace-scratchpad`, and `workspace-inspector` panes).
2. **`Session Directory` Never Hardcoded Outside the Tree + Optional Arc Floating Drawer (`⌘B`)**:
   - In docked mode (`directoryMode: 'docked'`), `session-directory` participates in the split tree identically to any other pane: users can dock `terminal` or `preview` directly beneath `session-directory`, stack `files` as a merged tab inside `session-directory`, or drag `session-directory` to the right edge.
   - Pressing `⌘B` (`Ctrl+B` on Windows/Linux) or selecting the **Arc Floating Directory Drawer** preset switches `directoryMode` to `'arc-drawer'`: `session-directory` detaches from `root` into a `186px` left-edge slide-out frosted-glass overlay (`transform: translateX(-106%) → translateX(0)`, `240ms` hover-leave grace timer), allowing multi-column parallel sessions to occupy **100% of the window width**.

### 3.2 Five Unity-Grade Free Drag-and-Drop Zones & Exact Hit-Testing Math

Pointer drag initiates after `> 5px` Euclidean movement (`Math.hypot(dx, dy) > 5`) from any panel header micromark/pill, any `session-directory` row, or **anywhere inside a panel body while holding `Alt`** (`Alt + pointerdown`):

| Drop Zone                        | Geometric Hit Condition                                                                                      | Visual Indicator (`.drop-ind` / `.top-hint-pill`) | Resulting Tree Mutation                                                                                                                 |
| :------------------------------- | :----------------------------------------------------------------------------------------------------------- | :------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Center Hinge Merge (`⊕`)**  | Inside `.panel-group` where `min(rx, 1 - rx, ry, 1 - ry) > 0.25`                                             | Full-pane inset ring (`⊕ Merge into group`)       | Appends panel into target `DockGroupNode.panelIds` and activates it (e.g., stacking 2 AI sessions or `session + diff` in one column).   |
| **2. Local 4-Way Split**         | Inside `.panel-group` outer `<= 25%` band (`argmin(rx, 1 - rx, ry, 1 - ry)` selects `left/right/top/bottom`) | `46%` half-pane magnetic preview card             | Replaces target `DockGroupNode` with a `50/50` `DockSplitNode` (`horizontal` for `left/right`, `vertical` for `top/bottom`).            |
| **3. Root Perimeter Full-Span**  | Within `14px` (`EDGE_BAND = 14`) of `.dock-arena` outer `top`, `bottom`, `left`, or `right` boundary         | `23%–24%` full-width / full-height perimeter band | Wraps entire `root` in a `25% / 75%` root `DockSplitNode` (e.g., 100% full-width bottom terminal spanning underneath directory + chat). |
| **4. Tear-Off Floating Window**  | Dragged up onto the top-bar float drop zone (`ev.clientY <= pillRect.bottom + 4`) or top-right `↗` click     | Top hint pill illuminates (`--accent` ring)       | Removes panel from `root` and spawns a `DockFloatingGroup` in `floats[]` (`border-radius: 15px`, free move, `nwse-resize`, `↙` dock).   |
| **5. `Alt` Anywhere Quick-Drag** | `Alt + pointerdown` on any non-interactive region inside a docked or floating panel                          | Tear-off capsule ghost follows cursor             | Enters the exact same Smart Breathing Seam + 4-zone/root/float drop choreography without reaching for the header.                       |

### 3.3 Built-In `Layout ▾` Presets & Zero-Unmount Portal Hosting

- **Starter `Layout ▾` Presets**:
  1. `underdir` (**Default Showcase — Directory + Bottom-Left Terminal**): Left `25%` column split vertically (`62%` `session-directory` over `38%` `[terminal, preview]`), right `75%` split into three parallel session columns (`[s1, s2]` | `[s3]` | `[s4, diff]`).
  2. `standard` (**Classic Left Directory + 3-Column Sessions + Bottom Workbench**): Left `23%` full-height `session-directory`, right `77%` split vertically (`78%` 3-column parallel sessions over `22%` `[terminal, diff, preview]`).
  3. `drawer` (**Arc Floating Directory Drawer + 100% Full-Width Sessions**): `directoryMode: 'arc-drawer'`, `100%` width 3-column parallel sessions over full-width `[terminal, diff, preview]`.
  4. Quick single/pair/wall presets: `focus` (100% single session), `pair` (50/50 side-by-side sessions), `wall` (2×2 four-session monitor grid).
- **Zero-Unmount Portal Invariant**: Every mounted `session:<threadId>`, `terminal`, and `preview` renders inside a stable `React.createPortal` host slot keyed by panel ID. Splitting, merging tabs, tearing off into `floats[]`, re-docking, or switching presets MUST NOT unmount active session views, interrupt streaming turns, lose terminal scrollback, or clear unsent composer drafts.

### 3.4 Trough-Free Session Headers (① Ink Micromark on Paper + ③ Smart Coalesce/Disperse)

- **100% Abolish Gray Tab Troughs & Generic Titles**: Full-width gray header bars and generic placeholder titles (such as `"Main Chat"` or `"Stage"`) are strictly prohibited. Every session pane displays its real thread title paired with a `6px` semantic status dot:
  - `run` (Executing): `--ok` (`#16A34A` light / `#3FD98A` dark) with soft `2.4s` breathing luminescence;
  - `think` (Reasoning / Streaming): `--think` (`#3B82F6` light / `#6EA8FF` dark);
  - `approval` (Pending Human Approval): amber `#F7A23B` with gentle halo pulse;
  - `error` (Failed / Interrupted): coral `#F45B5B`;
  - `idle` (Settled / Standby): `--dot-idle`.
- **Single-Tab Pane (`tabs.length === 1`, `data-tab-count="single"`)**:
  - Zero capsule frame, zero background trough. Status dot + title print directly onto the paper/mica top-left corner in `--tab-off` (`10.6px–13px`, weight `600`), brightening cleanly to `--ink` on panel focus or hover.
- **Multi-Tab Merged Pane (`tabs.length >= 2`, `data-tab-count="multi"`)**:
  - Automatically coalesces a lightweight rounded mist capsule track (`background: var(--tab-strip-bg)`, `border-radius: 99px`, `padding: 2px`).
  - The active item elevates as a crisp **Water-Droplet Pill** in light mode (`#FFFFFF` + `0 2px 6px rgba(25,42,85,0.13)`) or **Smoked Specular Crystal Pill** in dark mode (`rgba(255,255,255,0.10)` + `inset 0 1px 0 rgba(255,255,255,0.24)`). Clicking switches instantaneously; dragging pulls the tab out of the stack.

### 3.5 Top-Right Stealth Aux Capsule (`② hover-aux`) & "Park ≠ Destroy" Lifecycle

- Each docked or floating panel renders a top-right pure-icon frosted micro-capsule (`.hover-aux`: `[↗ Tear off to float]` + `[× Park off-canvas]`, or `[↙ Dock back to canvas]` when floating).
- **Default Invisiblity**: `.hover-aux` stays at **`opacity: 0; pointer-events: none`** during normal reading/coding and fades in (`140ms`) only when the pointer hovers over that specific panel.
- **"Park ≠ Destroy" Iron Law**: Clicking `×` strictly **parks the session off-canvas** (removes its panel ID from `root` / `floats[]` and returns it to off-canvas standby in `session-directory`). Background agent runs, approvals, and WebSocket streams continue uninterrupted; parking MUST NEVER delete, terminate, or archive a thread. (When only 1 docked panel remains on the canvas, `×` is omitted so the canvas never collapses to empty void.)

### 3.6 Zero-Badge Minimalist Session Directory

- **Strict Anti-Clutter Ban**: Directory rows MUST NOT render miniature layout grid stamps, `1·Stack / Full-Width` badges, or `4/6 On-Screen` counter pills.
- Each row contains **only the `5.5px` status dot + single-line truncated session title**, encoding all spatial and focus state through **three restrained typographic tiers**:
  1. **Off-Canvas Standby Session (`.sess-row.off`)**: Muted ink (`--ink-3`), regular weight (`font-weight: 440`), subdued dot (`opacity: 0.45`). Clicking opens/focuses it in the last focused session group; dragging places it anywhere on the canvas.
  2. **On-Canvas Open Session (`.sess-row.open`, docked or floating)**: Primary ink (`--ink`), **semibold weight (`font-weight: 650`)**, zero extra suffix badges.
  3. **Currently Focused Session (`.sess-row.focused`)**: The **only** row wearing a soft rounded highlight (`background: var(--accent-soft)`, `color: var(--accent)`, `font-weight: 680`), synchronized **bidirectionally in real time** whenever the user moves their pointer into, clicks, or keyboard-focuses (`⌥⌘[` / `⌥⌘]`) any session pane on the canvas.

---

## 4. Engineering Guardrails, Micro-Interactions & Zero-Residue V2 Replacement Architecture

### 4.1 Geometry & Motion Token Reference

| Token / Rule                   | Specification Value                                      | Engineering Invariant                                                                  |
| :----------------------------- | :------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| Outer Window Radius            | `18px` (`.a-window`) / `14px` (`.win-main` paper arena)  | Concentric curvature (`R_outer = R_inner + padding`)                                   |
| Breathing Card Radius          | `13px` (`.win-main.breathing-open .panel-group`)         | Active only while `dragActive === true`; `0px` radius at rest                          |
| Floating Window Radius         | `15px` (`.float-win`), min `180px × 120px`               | Clamped `4px` inside `.dock-arena` bounds                                              |
| Static Seam / Dynamic Seam     | `0px` static (`10px` invisible hit-zone) → `7px` dynamic | Splitter ratio clamped to prevent `< 180px` column collapse                            |
| Magnetic Seam Rail             | `2.5px` pill, `var(--seam-glow)` pure CSS gradient/glow  | Zero `backdrop-filter` on moving rail                                                  |
| `--ease-std` / `--dock`        | `140ms–180ms cubic-bezier(0.2, 0.8, 0.2, 1)`             | Hover disclosure, breathing seam expand/settle, dock snap                              |
| `--bloom` (Ink Bloom)          | `300ms ease-out`                                         | `2px` radial status-dot bloom when a background session finishes or settles            |
| `--spring-soft` (Card Whisper) | `200ms–480ms cubic-bezier(0.25, 1.15, 0.35, 1)`          | Subtle hinge-stack settle feedback when dropping a 2nd tab into `zone: 'center'`       |
| `--frame-tint` (Aurora Follow) | `600ms ease`                                             | Outer ambient tint drifts subtly (`6%–8%`) toward focused session provider accent      |
| Reduced Motion Fallback        | `@media (prefers-reduced-motion: reduce)`                | Freezes ambient drift and converts spatial transitions to `120ms` pure `opacity` fades |

### 4.2 Narrow-Column Container Queries (`container-type: inline-size`)

Every `.panel-group` declares `container-type: inline-size` and adapts deterministically across 5 width bands so 4–5 parallel columns never overlap or crush controls:

| Pane Inline Width | Layout Mode               | Deterministic Adaptation Rules                                                                                                         |
| :---------------- | :------------------------ | :------------------------------------------------------------------------------------------------------------------------------------- |
| `>= 560px`        | **Full**                  | Full micromark/droplet strip, hover action capsule, code line numbers, full Slim Composer with model/policy chips.                     |
| `400px – 559px`   | **Compact**               | Title ellipsis (`max-width: 160px`), code line numbers hidden, compact single-row Slim Composer (`40px`).                              |
| `280px – 399px`   | **Micro**                 | Header trims to status dot + `96px` title; code font steps down `1px` with horizontal scroll fade mask; **Slim Composer NEVER hides**. |
| `180px – 279px`   | **Vertical Capsule Rail** | Collapses into a vertical capsule session rail (vertical title + live status dot); clicking peeks/expands column temporarily.          |
| `< 180px`         | **Hard Engine Floor**     | Layout engine enforces `180px` minimum width; drag-split previews narrower than `180px` gracefully recommend `⊕` center hinge merge.   |

### 4.3 In-Place Background Approval Ribbon (`PluginApprovalStore`)

- When a session stacked in the background of a multi-tab group triggers a high-risk approval (`PluginApprovalStore`, 10-minute TTL per `AGENTS.md` §5), V2 MUST NOT pop a full-window blocking modal that interrupts typing in sibling columns.
- Instead, that specific column renders a **`28px` amber frosted-glass ribbon** right below `.pg-head` showing the session name, requested action summary, 10-minute TTL countdown ring, and inline `[Approve]` / `[Deny]` buttons (respecting local main-session authorization guards).

### 4.4 Settings Consolidation (20 Pages → 1 Canvas + 5 Groups) & Plugin Material Taming

- **Settings Slim-Down**: Consolidate V1's ~20 fragmented settings sub-routes into **1 clean paper canvas organized into 5 clear groups** with a sticky top `⌘,` (`Ctrl+,`) instant typeahead filter:
  1. **General** (language, workspace defaults, startup & update channel)
  2. **Agents & Providers** (core & plugin provider connections, coordinator routing, `$ai-review` bindings)
  3. **Plugins** (installed/bundled plugins with inline per-plugin configuration — settings live beside each plugin)
  4. **Layout & Appearance** (`appearanceMode` day/night auto-follow, `daylight-ice` + 3 dark materials, glass performance tier override, layout presets, keybindings)
  5. **Privacy & Security** (Egress Guard policy, approval audit chain, and an immutable **Zero-Telemetry Locked Badge** — brand guarantee, never a toggleable switch)
- **Plugin UI Material Taming**: Third-party and first-party `PluginNodeRenderer` surfaces (`@cobyte/plugin-ui-renderer`, strictly zero-`effect`) mounted inside `plugin-dock` automatically inherit `--pg-bg`, `--ink`, `--ink-2`, `--code-bg`, and V2 concentric border-radius tokens (`4 / 6 / 8 / 12 / 15 / 18px`) so plugins compose cleanly without injecting clashing `1px` dark borders.

### 4.5 Mobile Remote Cockpit (`apps/remote` & `mobile-shell/`) Semantic Projection

- Opening a multi-column desktop workspace from an iPhone/mobile browser MUST project **semantic session state** rather than shrinking 3 desktop columns horizontally:
  - Top navigation renders a **Stage-Strip** horizontal frosted-glass droplet filmstrip showing all on-canvas sessions with live status dots (`run` / `think` / `approval` / `error` / `idle`).
  - Tapping any droplet performs a **1:1 full-screen takeover** of that session (with optional compact pills beneath the strip to summon `Terminal` or `Diff` and a miniature layout indicator reflecting desktop column arrangement).

### 4.6 100% Complete V1 UI Eradication & "Dual Clients Sharing One Live V1 Server" Development Architecture

- **100% In-Place V1 UI Eradication (Zero `V1 ⇄ V2` Toggle, Zero Dual-Route Residue)**:
  - **No `V1 ⇄ V2` switch or parallel `apps/web/src/v2/` shadow tree**: To prevent permanent coupling and unremovable legacy debt, `feat/web-ui-v2` reshapes `apps/web/src/` directly in-place.
  - Legacy V1 `Sidebar.tsx`, `RightPanelTabs.tsx`, `ThreadTerminalDrawer.tsx`, the ~20 fragmented settings pages, and all `1px` gray/black nested card wrappers are **100% removed with zero legacy residue**.
  - The 4 plugin UI slots tracked under `ui-slots-v01` in [seam-ledger.json](../../seam-ledger.json) migrate directly onto V2's frameless paper/glass hosts, updating `seam-ledger.json` synchronously so `node scripts/check-seams.ts --base develop` passes cleanly.
- **Zero-Interruption Dogfooding via "Dual Clients Connected to Single Live V1 Server"**:
  - The installed production V1 `CoByte.exe` stays continuously running, exclusively owning the local `apps/server` (`127.0.0.1:3773`) and `~/.cobyte/userdata/statev2.sqlite`.
  - `feat/web-ui-v2` starts **only the pure-blood V2 Web client** — connecting to the live V1 Server via [apps/web/vite.config.ts](../../apps/web/vite.config.ts) single-origin reverse proxy (`COBYTE_SINGLE_ORIGIN_DEV=1` + `COBYTE_PORT=3773`) or native CoByte environment pairing, **never opening or mutating `statev2.sqlite` directly**.
  - Both V1 (`CoByte.exe`) and V2 (pure Web client) share the same event-sourced V1 Server in real time with millisecond synchronization: daily agent workflows run directly in V2, while any V2 HMR reload or in-progress UI debug error falls back instantaneously to the already-open V1 window with **zero interruption to running background agents**.
  - Throughout development against the live V1 Server, V2's new client-only states (multi-session recursive dock tree JSON, `appearanceMode`, and `darkMaterial` preferences) persist in client-side `uiStateStore` / `localStorage` (`cobyte:workspace-dock-layout:v2`, `cobyte:v2-appearance:v1`), guaranteeing **100% Wire Schema compatibility** without restarting V1 Server. Once `feat/web-ui-v2` passes full acceptance and ships, it cleanly replaces V1 in a single upgrade.

---

## 5. Phased Implementation Plan & Acceptance Gates (`feat/web-ui-v2`)

### Phase 1 · Foundation: Material Engine, Unified Equal-Citizen Dock Tree & In-Place V2 Workspace Shell

- **Scope**:
  - Extend `@cobyte/client-runtime/state/workspace-layout` with V2 equal-citizen panel descriptors (`session:<id>`, `session-directory`, `terminal`, `diff`, `preview`, `files`, `settings`, `plugin-dock`), `floats[]`, `directoryMode: 'docked' | 'arc-drawer'`, 5-zone + `14px` root-edge hit-testing helpers, and V2 presets (`underdir`, `standard`, `drawer`, `focus`, `pair`, `wall`).
  - Add client-persisted (`uiStateStore` / `localStorage`, 100% V1 Server wire-compatible) `appearanceMode`, `lightMaterial`, `darkMaterial`, and `glassPerformanceTier` settings with real-time Electron `nativeTheme` + `prefers-color-scheme` day/night auto-follow (`daylight-ice` ↔ `obsidian-aurora` defaults, plus `titanium-obsidian` and `nebula-translucent`).
  - Reshape `apps/web/src/` outer workspace shell in-place (retiring V1 `Sidebar.tsx` / `RightPanelTabs.tsx` / `ThreadTerminalDrawer.tsx` wrapper hierarchy), wire CSS material token sheets, Smart Breathing Seam (`0px` static → `7px` drag gap + `13px` cards + pure-gradient rail), zero-unmount portal host, desktop `mica` / `under-window` configuration, and `seam-ledger.json` `ui-slots-v01` mapping.
- **Acceptance Gates**:
  - Vitest unit coverage for V2 `workspace-layout` tree mutations (split, merge, root-edge full-span, tear-off float, park off-canvas, preset round-trip, corrupt storage fallback).
  - Pure V2 dev client connects cleanly via `COBYTE_SINGLE_ORIGIN_DEV=1 COBYTE_PORT=3773` to a V1 Server protocol baseline with real-time day/night switching and zero `check-seams.ts` or `check-zero-telemetry.ts` violations.

### Phase 2 · Parallel Session Surfaces: Editorial Stream, Zero-Badge Directory & Guardrails

- **Scope**:
  - Implement V2 trough-free headers (single-tab paper micromark vs multi-tab coalesced droplet/smoked crystal capsule + hover-only `[↗]` / `[×]` stealth capsule).
  - Implement Zero-Badge `Session Directory` (docked node + `⌘B` Arc drawer) with 3-tier typography (`440` off-canvas / `650` on-canvas / `--accent-soft` bidirectional focus highlight).
  - Mount editorial card-free multi-session conversation streams + Slim Composer, docked/floating `Terminal`, `Diff`, `Preview`, and `Files` panes, 5-tier Container Queries (`180px` floor + vertical rail), and `28px` amber in-place background approval ribbon; prune superseded V1 layout wrappers cleanly (`knip:check` clean).
- **Acceptance Gates**:
  - Browser tests (`await using screen = await render(...)`) verifying 4 simultaneous live sessions + `Terminal` docked beneath `Session Directory`, zero remount during drag-split/float, `"Park ≠ Destroy"` session retention, bidirectional focus sync, and 10-locale `i18n-check.ts` parity.

### Phase 3 · Ecosystem & Cross-Surface Polish: 5-Group Settings, Plugin Taming & Mobile `Stage-Strip`

- **Scope**:
  - Replace V1's ~20 scattered settings pages with the consolidated 1-canvas 5-group `Settings` (`⌘,` instant filter + locked Zero-Telemetry badge) and complete `plugin-dock` material token inheritance.
  - Wire the 3 signature micro-interactions (Ink Bloom `300ms`, Card Whisper `200ms`, Aurora Follow `600ms` with `prefers-reduced-motion` compliance).
  - Deliver mobile/remote `Stage-Strip` horizontal droplet session projection in `apps/remote`.
- **Acceptance Gates**:
  - 144Hz frame-pacing check confirming zero real-time `backdrop-filter` resampling on moving drag rails, `T0/T1/T2` degradation verification, zero dead V1 components verified by `vp run knip:check`, mobile `Stage-Strip` 1:1 session switching test, and full repository gates (`vp fmt`, `vp lint --quiet`, `typecheck`, `check-seams.ts`, `check-zero-telemetry.ts`, `i18n-check.ts`).

---

## 6. Execution Isolation Charter, Multi-Model Orchestration & Pre-Dev Readiness

> Detailed source-level seam migration map & pre-development runbook: [openspec/changes/cobyte-web-ui-v2/handoff.md](../../openspec/changes/cobyte-web-ui-v2/handoff.md).

### 6.1 Absolute Branch & Runtime Isolation Iron Laws (Highest Priority)

While the maintainer continues using the daily `develop` desktop package, all V2 engineering MUST remain 100% isolated inside the `feat/web-ui-v2` worktree until explicit sign-off to replace V1 and merge into `develop`:

1. **Branch & Worktree Lock**: Modify files and create local commits **exclusively** inside the `feat/web-ui-v2` worktree.
2. **No Premature Merge**: **NEVER** merge `feat/web-ui-v2` into `develop` (or `main`) and **NEVER** push/tag without explicit maintainer instruction.
3. **Primary Checkout & Live Database Non-Interference**: **NEVER** modify the primary `develop` checkout (`E:\CoByte`) and **NEVER** open, read-write, or migrate the live production database under `~/.cobyte/userdata` (`statev2.sqlite`).
4. **No Quick Local Update Overwrite**: **NEVER** run `node scripts/notify-local-update.ts` or overwrite `release/local-package.json`, preserving the maintainer's running `develop` desktop installation undisturbed.

### 6.2 Live `develop` Server (`127.0.0.1:3773`) Dual-Client Parallel Testing

- No `V1 ⇄ V2` runtime switch or dual-route shadow tree exists in code: `apps/web/src/` is reshaped directly in-place with 100% V1 UI removal and synchronized `ui-slots-v01` host migration in [seam-ledger.json](../../seam-ledger.json).
- To test V2 live against real projects and running agents without touching `statev2.sqlite`, start only the pure V2 Vite client proxied to the maintainer's running `develop` Server (`127.0.0.1:3773`):
  ```powershell
  $env:COBYTE_SINGLE_ORIGIN_DEV = "1"
  $env:COBYTE_PORT = "3773"
  vp --filter @cobyte/web dev
  ```
- Multi-session dock topology (`cobyte:workspace-dock-layout:v2`) and material preferences (`cobyte:v2-appearance:v1`) persist in client-local storage (`uiStateStore` / `localStorage`) so V2 remains 100% Wire-Schema compatible with the running `develop` Server.

### 6.3 `Gemini-Fable-GPT` Multi-Model Division & Per-Phase Commit Discipline

- **Gemini (L0 Coordinator & Cross-Surface Integrator)**: Orchestrates `feat/web-ui-v2` worktree execution, cross-package wiring, Electron `mica` / `under-window` host config, `seam-ledger.json` & 10-locale i18n synchronization, and per-phase Conventional Commits.
- **FableAI (`claude-fable-5-2`)**: Crafts optical CSS token sheets (`1 Light + 3 Dark`), Smart Breathing Seam & tear-off glass choreography, trough-free micromarks/droplet capsules, editorial card-free conversation streams, and independent `$ai-review` UX sign-off.
- **GPT / Codex (`gpt-6.2-sol`)**: Implements and stress-tests the pure deterministic `@cobyte/client-runtime/state/workspace-layout` V2 recursive split/float engine, hit-testing geometry, defensive persistence codecs, `knip` dead-code audits, and Vitest unit/browser suites.
- **Per-Phase Commit Rule**: Each completed phase (Phase 1, Phase 2, Phase 3) MUST pass its verification gates (`vp fmt`, `vp lint --quiet`, `vp run knip:check`, `node scripts/check-seams.ts --base develop`, `node scripts/check-zero-telemetry.ts`, `node scripts/i18n-check.ts`, `typecheck`, and targeted tests) and land as a clean, self-contained English Conventional Commit on `feat/web-ui-v2`.
