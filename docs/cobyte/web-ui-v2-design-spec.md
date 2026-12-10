# CoByte V2 Client UI Visual, Spatial Topology & Cross-Surface Architecture Specification

> **Status**: Finalized & Locked by Maintainer Sign-Off (2026-12-09 — Macro Constitution + Blocks 1–7 & Unified 4-Gesture Grammar) · Branch: `feat/web-ui-v2`
> **Companion Chinese Specification**: [web-ui-v2-design-spec.zh-CN.md](./web-ui-v2-design-spec.zh-CN.md)
> **OpenSpec Change Package**: [openspec/changes/cobyte-web-ui-v2/](../../openspec/changes/cobyte-web-ui-v2/)

> [!IMPORTANT]
> This specification is the authoritative visual, spatial, and interaction contract (Single Source of Truth) for `feat/web-ui-v2` across Web, Electron Desktop (`macOS` & `Windows 11`), and Mobile Remote surfaces. Implementing agents MUST NOT regress to legacy `1px` gray/black bordered boxes, full-width gray tab troughs, badge-cluttered session rows, or hardcoded external sidebars outside the unified dock tree.

---

## 1. Aesthetic Constitution & Generational Positioning

### 1.1 Spatial Topology Leap — "Equal-Citizen Unified Workspace"

- **Eliminate V1's 4-layer nested container silos**: V2 abolishes the rigid V1 wrapper hierarchy (outer `apps/web/src/components/Sidebar.tsx` → `apps/web/src/routes/_chat.tsx` mounting `apps/web/src/components/workspace/WorkspaceDockShell.tsx` over `dockview` → embedded `apps/web/src/components/RightPanelTabs.tsx` → bottom `apps/web/src/components/ThreadTerminalDrawer.tsx`).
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
| `darkMaterial`   | `'obsidian-aurora' \| 'titanium-obsidian' \| 'nebula-translucent'` | `'obsidian-aurora'` | **Default Dark locked to `obsidian-aurora` (Obsidian Aurora Glass)**. Both **`titanium-obsidian` (Titanium Obsidian)** and **`nebula-translucent` (Nebula Translucent)** remain selectable under **Settings → Appearance & Layout → Dark Material Style**. |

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
     - `settings` — in-place 7-category paper Settings surface (expandable over the right workspace or shrunk into a side-by-side split column via `[◫ Side-by-Side Appearance]`);
     - `plugin-dock` (`plugin-dock:<pluginId>`) — first-party and third-party plugin dock panels (plus existing `quick-commands`, `workspace-scratchpad`, and `workspace-inspector` panes).
2. **`Session Directory` Never Hardcoded Outside the Tree + Optional Arc Floating Drawer (`⌘B`)**:
   - In docked mode (`directoryMode: 'docked'`, `220px` default width, `tone-1`), `session-directory` participates in the split tree identically to any other pane: users can dock `terminal` or `preview` directly beneath `session-directory`, stack `files` as a merged tab inside `session-directory`, or drag `session-directory` to the right edge.
   - Pressing `⌘B` (`Ctrl+B` on Windows/Linux), clicking the hover-only `◧` collapse icon, or selecting the **Arc Floating Directory Drawer** preset switches `directoryMode` to `'arc-drawer'`: `session-directory` detaches from `root` into an `8px` left-edge trigger / `220px` slide-out frosted-glass overlay (`transform: translateX(-106%) → translateX(0)`, `240ms` hover-leave grace timer), allowing multi-column parallel sessions to occupy **100% of the window width**.

### 3.2 Five Unity-Grade Free Drag-and-Drop Zones, Interactive Exclusions & Hit-Testing Priority

Pointer drag initiates after `> 5px` Euclidean movement (`Math.hypot(dx, dy) > 5`) from any panel header micromark/pill, any `session-directory` row, or **non-interactive panel body areas while holding `Alt`** (`Alt + pointerdown`, strictly **excluding** editors/inputs, active text selections, buttons, links, menus, and scrollbars).

- **Deterministic Drag Hit-Testing Priority**:
  1. **Highlighted Plain-Text Selection Drag** (native `text/plain` without `application/x-cobyte-v2-object` handle MIME): **NEVER** triggers Smart Breathing Seam or spatial dock splits and **NEVER** converts into a capsule; drops raw editable characters directly at the composer caret.
  2. **V2 UI-Object Handle Drag** (`application/x-cobyte-v2-object` from top source thumbs/pills, directory rows, `Edit` rows, subagent rows, or diff gutter handles): when the pointer is inside an active `.composer-drop-zone`, **Composer Citation/Attachment Drop takes strict precedence** over panel spatial dock zones; outside `.composer-drop-zone`, resolves deterministically across the spatial dock zones below (`float` → `14px` `root-perimeter` → `<= 25%` 4-way split → `> 25%` center hinge).

| Drop Zone                        | Geometric Hit Condition                                                                                                                         | Visual Indicator (`.drop-ind` / `.top-hint-pill`)     | Resulting Tree Mutation                                                                                                                 |
| :------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Center Hinge Merge (`⊕`)**  | Inside `.panel-group` where `min(rx, 1 - rx, ry, 1 - ry) > 0.25` (outside `.composer-drop-zone`)                                                | Full-pane inset ring (`⊕ Merge into group`)           | Appends panel into target `DockGroupNode.panelIds` and activates it (e.g., stacking 2 AI sessions or `session + diff` in one column).   |
| **2. Local 4-Way Split**         | Inside `.panel-group` outer `<= 25%` band (`argmin(rx, 1 - rx, ry, 1 - ry)` selects `left/right/top/bottom`, outside composer zone)             | `46%` half-pane magnetic preview card                 | Replaces target `DockGroupNode` with a `50/50` `DockSplitNode` (`horizontal` for `left/right`, `vertical` for `top/bottom`).            |
| **3. Root Perimeter Full-Span**  | Within `14px` (`EDGE_BAND = 14`) of `.dock-arena` outer `top`, `bottom`, `left`, or `right` boundary                                            | `23%–24%` full-width / full-height perimeter band     | Wraps entire `root` in a `25% / 75%` root `DockSplitNode` (e.g., 100% full-width bottom terminal spanning underneath directory + chat). |
| **4. Tear-Off Floating Window**  | Dragged above the `.dock-arena` top tear-off threshold or top-right hover `↗` click                                                             | Top-edge float drop cue illuminates (`--accent` ring) | Removes panel from `root` and spawns a `DockFloatingGroup` in `floats[]` (`border-radius: 15px`, free move, `nwse-resize`, `↙` dock).   |
| **5. `Alt` Anywhere Quick-Drag** | `Alt + pointerdown` strictly on non-interactive panel body areas (excluding editors/inputs, text selections, buttons, links, menus, scrollbars) | Tear-off capsule ghost follows cursor                 | Enters the exact same Smart Breathing Seam + 4-zone/root/float drop choreography without reaching for the header.                       |

### 3.3 Built-In Layout Presets (`◫`) & Zero-Unmount Portal Hosting

- **Starter Layout Presets** (launched via the directory footer `◫` icon or `⌘K`):
  1. `underdir` (**Default Showcase — Directory + Bottom-Left Terminal**): Left `25%` column split vertically (`62%` `session-directory` over `38%` `[terminal, preview]`), right `75%` split into three parallel session columns (`[s1, s2]` | `[s3]` | `[s4, diff]`).
  2. `standard` (**Classic Left Directory + 3-Column Sessions + Bottom Workbench**): Left `23%` full-height `session-directory`, right `77%` split vertically (`78%` 3-column parallel sessions over `22%` `[terminal, diff, preview]`).
  3. `drawer` (**Arc Floating Directory Drawer + 100% Full-Width Sessions**): `directoryMode: 'arc-drawer'`, `100%` width 3-column parallel sessions over full-width `[terminal, diff, preview]`.
  4. Quick single/pair/wall presets: `focus` (100% single session), `pair` (50/50 side-by-side sessions), `wall` (2×2 four-session monitor grid).
- **Zero-Unmount Portal Invariant**: Every mounted `session:<threadId>`, `terminal`, and `preview` renders inside a stable `React.createPortal` host slot keyed by panel ID. Splitting, merging tabs, tearing off into `floats[]`, re-docking, or switching presets MUST NOT unmount active session views, interrupt streaming turns, lose terminal scrollback, or clear unsent composer drafts.

### 3.4 Trough-Free `36px` Session Headers (① Ink Micromark on Paper + ③ Smart Coalesce/Disperse)

- **100% Abolish Gray Tab Troughs & Generic Titles**: Full-width gray header bars and generic placeholder titles (such as `"Main Chat"` or `"Stage"`) are strictly prohibited. Every session pane displays its real thread title paired with a `6px` 6-state semantic status dot:
  - `running` (Executing): emerald `--ok` (`#16A34A` light / `#3FD98A` dark) with soft `2.4s` breathing luminescence;
  - `thinking` (Reasoning / Streaming): ice-blue `--think` (`#3B82F6` light / `#6EA8FF` dark);
  - `approval / question` (Pending Human Approval / Input): amber `#F7A23B` with gentle halo pulse;
  - `error` (Failed / Interrupted): coral `#F45B5B`;
  - `unread completed` (Finished off-focus / awaiting read): glowing white;
  - `idle` (Settled / Standby): muted gray `--dot-idle`.
- **Single-Tab Pane (`tabs.length === 1`, `data-tab-count="single"`)**:
  - Zero capsule frame, zero background trough. `6px` dot + `13px` bold title (double-click inline rename; child/side-chat column prepends `← Parent ⁄` breadcrumb) + 1-size-smaller monospace branch trigger `⑂ branch · #PR ✓ ▾`.
  - The right side is 100% blank at rest unless live work or a side chat exists, revealing compact symbol+count badges (`↳ 2`, `>_ 1`, `💬 1`).
- **Multi-Tab Merged Pane (`tabs.length >= 2`, `data-tab-count="multi"`)**:
  - Automatically coalesces a smoked crystal / water-droplet capsule rail (`background: var(--tab-strip-bg)`, `border-radius: 99px`, `padding: 2px`) carrying real-time status dots on background tabs, hover-only tiny `×` on individual tab tails, and drag-tab-to-split, plus a single active-session `⑂ branch ▾` trigger beside the rail.
  - The active item elevates as a crisp **Water-Droplet Pill** in light mode (`#FFFFFF` + `0 2px 6px rgba(25,42,85,0.13)`) or **Smoked Specular Crystal Pill** in dark mode (`rgba(255,255,255,0.10)` + `inset 0 1px 0 rgba(255,255,255,0.24)`). Clicking switches instantaneously; dragging pulls the tab out of the stack.

### 3.5 Top-Right Stealth Aux Capsule (`② hover-aux`) & "Park ≠ Destroy" Lifecycle

- Each docked or floating session column keeps its top-right utility controls (`[🔍 Find ⌘F]` floating non-shifting search pill, `[⋯]`, `[↗ / ↙]`, `[× Park]`) hidden at rest (**`opacity: 0; pointer-events: none`**) and fades them in (`140ms`) only on column hover (while active `↳ 2`, `>_ 1`, `💬 1` micro-badges remain visible when live work exists).
- **"Park ≠ Destroy" Iron Law & Last-Pane Exit Contract**: Clicking `×` strictly **parks the session off-canvas** (removes its panel ID from `root` / `floats[]` and returns it to off-canvas standby in `session-directory`). Background agent runs, approvals, and WebSocket streams continue uninterrupted; parking MUST NEVER delete, terminate, or archive a thread. `×` is hidden **ONLY on the last remaining primary top-level panel** so the canvas never collapses to empty void; if the last remaining docked panel is a **Side Chat** (or child subagent pane), `×` remains active and restores that slot to its `parentThreadId` session (or a clean New Session draft if the parent was deleted) so the user is never trapped. Side Chat close follows a strict 3-state rule: ① unsent local-only draft discards local state; ② server-created `forkSideChat` thread unmounts from the dock tree and delegates cleanup to V1's server-authoritative `deleteThread({ threadId, onlyIfUnused: true })` (`useRightPanelSurfaceClose.ts:72-84` → `Orchestrator.ts:18479-18490` lock-protected check) so concurrent turns from another client are never lost; ③ used Side Chat (has messages/runs) parks off-canvas and remains recoverable via parent `💬 N` or indented directory sub-rows.

### 3.6 Minimalist Session Directory (`220px`, `tone-1`, Live-Only Symbol Badges & Bidirectional Focus)

- **Strict Anti-Clutter Ban**: Directory rows MUST NOT render static miniature layout grid stamps, `1·Stack / Full-Width` badges, or `4/6 On-Screen` counter pills.
- Each session row renders a **`6px` 6-state status dot + single-line truncated session title** with **three restrained typographic tiers**:
  1. **Off-Canvas Standby Session (`.sess-row.off`)**: Muted ink (`--ink-3`), regular weight (`font-weight: 440`), subdued dot (`opacity: 0.45`). Clicking opens/focuses it in the last focused session group; dragging places it anywhere on the canvas.
  2. **On-Canvas Open Session (`.sess-row.open`, docked or floating)**: Primary ink (`--ink`), **semibold weight (`font-weight: 650`)**, zero static suffix badges.
  3. **Currently Focused Session (`.sess-row.focused`)**: The **only** row wearing a soft rounded highlight (`background: var(--accent-soft)`, `color: var(--accent)`, `font-weight: 680`), synchronized **bidirectionally in real time** whenever the user moves their pointer into, clicks, or keyboard-focuses (`⌥⌘[` / `⌥⌘]`) any session pane on the canvas.
- **Live-Only Tail Symbol Badge**: A compact tail symbol badge (`↳ N · >_ M · 💬 K`) appears **ONLY** when live subagents, background processes/scripts, or side chats exist for that session; clicking it expands indented child rows directly underneath (see §7.3 Block 1).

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

| Pane Inline Width | Layout Mode               | Deterministic Adaptation Rules                                                                                                                                                      |
| :---------------- | :------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `>= 560px`        | **Full**                  | Full `36px` micromark/droplet strip, hover action capsule, code line numbers, full Slim Composer (`+`, `Model ▾`, `💬`, `↑`).                                                       |
| `400px – 559px`   | **Compact**               | Title ellipsis (`max-width: 160px`), code line numbers hidden, compact single-row Slim Composer (`40px`).                                                                           |
| `280px – 399px`   | **Micro**                 | Header trims to status dot + `96px` title; `💬` Side Chat folds into `+` below `340px`; code font steps down `1px` with horizontal scroll fade mask; **Slim Composer NEVER hides**. |
| `180px – 279px`   | **Vertical Capsule Rail** | Collapses into a vertical capsule session rail (vertical title + live status dot); clicking peeks/expands column temporarily.                                                       |
| `< 180px`         | **Hard Engine Floor**     | Layout engine enforces `180px` minimum width; drag-split previews narrower than `180px` gracefully recommend `⊕` center hinge merge.                                                |

### 4.3 Two Distinct Approval Contracts (`PluginApprovalStore` vs `ProviderApprovalDecision`) & Quota Micro-Ribbons

V2 MUST NEVER pop a full-window blocking modal that interrupts typing in sibling columns, and MUST strictly separate CoByte's two server approval contracts — never conflating control-plane security gates with provider runtime tool prompts:

1. **Control-Plane High-Risk Approvals (`PluginApprovalStore`, `apps/server/src/plugins/BuiltinPluginRuntime.ts:372-388`, `resolveApproval`)**:
   - Governs privileged control-plane mutations (firewall policy changes, enabling unapproved local plugins, high-risk settings, provider mutations, legacy imports, storage cleanup, tunnel/terminal host actions per `AGENTS.md` §5): **10-minute TTL**, local active main-session initiation only, authenticated human host resolution executed atomically via `hostMutationExecutor`, recorded in tamper-evident hash-chained audit logs.
   - Renders **ONLY one-time `[Approve]` (`approve`) and `[Reject]` (`reject`) actions — NEVER `Always allow` or any session-wide bypass**.
   - **Active tab**: renders a **`30px` Amber Control-Plane Approval Ribbon** pinned directly above the Slim Composer (`0px` when inactive).
   - **Background merged tab**: renders a **`28px` amber frosted-glass ribbon** right below `.pg-head` showing the session name, requested action summary, 10-minute TTL countdown ring, and one-time `[Approve]` / `[Reject]` buttons.
   - Active-tab `30px` ribbon, background merged-tab `28px` column-top ribbon, and Settings Category 6 (`Privacy & Firewall`) approval queue stay **100% synchronized on the same server `requestId`**.
2. **Provider Runtime Tool/Command Approvals (`ProviderApprovalDecision`, `apps/web/src/components/chat/ComposerPendingApprovalActions.tsx:29-39`)**:
   - Governs per-turn agent tool/shell execution requests within a session.
   - Renders in the active tab's `30px` composer-top ribbon (and notifies background merged tabs via amber dot / `28px` header cue) with **`[Approve]` (`accept`)**, capability-gated **`[Always allow ▾]` (`acceptForSession`, rendered ONLY when supported by that provider's option list)**, and **`[Decline]` (`decline`, plus `Cancel` when exposed)**.
3. **Quota Cooldown Ribbon**: When rate-limited, the same composer-top slot renders an **Ice-Blue Quota Cooldown Ribbon** (`Switch to fallback / Snooze`).

### 4.4 In-Place 7-Category Paper Settings (`⌘,`), Deep-Link/Scope Resolver & Plugin Material Taming

- **In-Place Paper Sheet + Left 7 Short Categories**: Replaces `apps/web/src/routes/_chat.settings.tsx`, V1's 25 fragmented settings sub-routes, and the legacy `CoByte Control Center` modal with an **in-place paper sheet** opening directly over the right workspace area without a dark modal backdrop (`session-directory` remains visible; `Esc` or `← Back` returns immediately; top-right `[◫ Side-by-Side Appearance]` shrinks Settings into a right split column beside live chat/code).
- **Deterministic Legacy Deep-Link, `?scope=`, `#hash` & Historical Alias Resolver (`_chat.settings.tsx:190-198`)**: Maps all 25 legacy `/settings/<subroute>` paths plus historical aliases (**`integrations` → Category 2 `Models & Agents` Browser & Integrations section**; **`beta` / `labs` → Category 7 `Storage, Diagnostics & Updates` Labs section**) into V2's 7 categories while preserving `?scope=` (alongside `?project=`, `?machine=`, `?checkout=`, `?environmentId=` scope parameters, pre-activating the scoped machine/project/worktree override target) and `#hash` control scroll/focus so existing shortcuts, bookmarks, and internal links never break.
- **7 Pure-Text Left Categories** (with a single `40px` top bar housing `← Back (Esc)`, cross-category fuzzy search, and `[◫ Side-by-Side Appearance]`):
  1. **General & Workspace**
  2. **Models & Agents**
  3. **Appearance & Layout**
  4. **Plugins & Extensions** (inline accordion config + Hot Reload + `ui-slots-v01` host)
  5. **Bots & Remote**
  6. **Privacy & Firewall** (immutable **Zero-Telemetry Locked Badge**, Egress Guard L1, 10-min TTL one-time `[Approve]`/`[Reject]` `PluginApprovalStore` queue synchronized with composer/header ribbons & hash-chained audit log)
  7. **Storage, Diagnostics & Updates**
- **Buttonless Rows & Zero Resting Scope Clutter**: Un-overridden rows show zero resting `Inherit Global` gray badges (hover reveals `Set for project ▾`; only overridden rows display ice-blue `Only <project> ×`). Provider and Plugin summary rows omit trailing `[Configure ▾]` button boxes — clicking anywhere on the row expands its inline config accordion (see §7.9 Block 7).
- **Plugin UI Material Taming**: Third-party and first-party `PluginNodeRenderer` surfaces (`@cobyte/plugin-ui-renderer`, strictly zero-`effect`) mounted inside `plugin-dock` automatically inherit `--pg-bg`, `--ink`, `--ink-2`, `--code-bg`, and V2 concentric border-radius tokens (`4 / 6 / 8 / 12 / 15 / 18px`) so plugins compose cleanly without injecting clashing `1px` dark borders.

### 4.5 Mobile Remote Cockpit (`apps/remote` & `mobile-shell/`) V1-Compatible `Stage-Strip`

- Opening a multi-column workspace from an iPhone/mobile browser MUST project **server-synchronized session state** rather than shrinking desktop columns horizontally:
  - **V1-Compatible State Source**: Because desktop `cobyte:workspace-dock-layout:v2` lives in desktop client-local storage for 100% V1 Server Wire Schema compatibility, `apps/remote` derives its top horizontal **`Stage-Strip`** frosted-glass droplet filmstrip deterministically from **V1 Server's already-synchronized thread shell stream** (active/running/pending-approval/unread non-settled sessions ordered by live activity, pin state, and recency), combined with the remote client's own `cobyte:remote-stage-strip:v1` pinned/selected session state for 1:1 takeover and reconnect — **without** claiming cross-device projection of desktop-local split-tree pixel geometry over V1 wire.
  - Tapping any droplet performs a **1:1 full-screen takeover** of that session (with live status dots `run` / `think` / `approval` / `error` / `idle` and compact pills beneath the strip to summon `Terminal` or `Diff`).

### 4.6 100% Complete V1 UI Eradication, Atomic Seam Cutover & "Dual Clients Sharing One Live V1 Server" Development Architecture

- **100% In-Place V1 UI Eradication (Zero `V1 ⇄ V2` Toggle, Zero Dual-Route Residue)**:
  - **No `V1 ⇄ V2` switch or parallel `apps/web/src/v2/` shadow tree**: To prevent permanent coupling and unremovable legacy debt, `feat/web-ui-v2` reshapes `apps/web/src/` directly in-place.
  - Note on real V1 entry topology: `apps/web/src/routes/_chat.tsx` currently mounts `apps/web/src/components/workspace/WorkspaceDockShell.tsx` hosting a `dockview` `PluginDockPanelHost`, alongside `apps/web/src/components/Sidebar.tsx` (`AppSidebarLayout.tsx`), `apps/web/src/components/RightPanelTabs.tsx` (`chat/RightPanelSurfaceContent.tsx`), `apps/web/src/components/ThreadTerminalDrawer.tsx`, `apps/web/src/routes/_chat.settings.tsx` + 25 legacy settings sub-route files (`SettingsSidebarNav.tsx`), and `CoByteControlCenterModal.tsx`.
  - **Atomic Per-Phase Seam (`ui-slots-v01`) & Host Cutover Schedule**: Every `ui-slots-v01` anchor migration in [seam-ledger.json](../../seam-ledger.json), route/shell switch, and superseded legacy host deletion lands atomically in the **same phase commit** so there are zero duplicate mounts and zero broken intermediate gates:

| Phase       | In-Place Host Cutover & Legacy File Retirement                                                                                                                                                                                                                                                                                                                        | Atomic `ui-slots-v01` Seam Anchor State (`seam-ledger.json`)                                                                                                                                                   | Required Commit Gates                                               |
| :---------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------ |
| **Phase 1** | Reshape `apps/web/src/components/workspace/WorkspaceDockShell.tsx` (mounted by `apps/web/src/routes/_chat.tsx`) in-place from `dockview` to V2 `UnifiedDockTree` + zero-unmount Portal host; keep existing chat timeline, status/header, and settings hosts mounted inside V2 portal slots.                                                                           | Atomically migrate `dockPanel` (`PluginDockPanelHost`) anchor onto V2's `plugin-dock` pane host (zero duplicate mounts); `timelineCard`, `statusBarItem`, and `settingsSection` remain mounted & functional.   | `node scripts/check-seams.ts --base develop` PASS, `typecheck` PASS |
| **Phase 2** | Deliver V2 `Session Directory`, `36px` session headers, `Messages Timeline`, `Slim Composer`, and `34px` aux panels; delete superseded `apps/web/src/components/Sidebar.tsx` (`AppSidebarLayout.tsx`), `apps/web/src/components/RightPanelTabs.tsx` (`chat/RightPanelSurfaceContent.tsx`), and `apps/web/src/components/ThreadTerminalDrawer.tsx` in the same commit. | Atomically migrate `timelineCard` (`PluginTimelineCardHost`) and `statusBarItem` (`PluginStatusBarStrip`) anchors onto their V2 timeline/composer hosts in the same commit (`settingsSection` remains intact). | `check-seams.ts` + `vp run knip:check` + `i18n-check.ts` PASS       |
| **Phase 3** | Replace `apps/web/src/routes/_chat.settings.tsx`, the 25 legacy settings sub-route files, `SettingsSidebarNav.tsx`, and `CoByteControlCenterModal.tsx` with V2's In-Place 7-Category Settings surface (plus legacy deep-link/scope/hash/alias resolver) in the same commit.                                                                                           | Atomically migrate `settingsSection` (`PluginSettingsSidebarGroup`) anchor onto Category 4 (`Plugins & Extensions`) in the same commit; all 4 `ui-slots-v01` slots now live on V2 frameless hosts.             | `check-seams.ts` + `vp run knip:check` + full repo gates PASS       |

- **Zero-Interruption Dogfooding via "Dual Clients Connected to Single Live V1 Server"**:
  - The installed production V1 `CoByte.exe` stays continuously running, exclusively owning the local `apps/server` (`127.0.0.1:3773`) and `~/.cobyte/userdata/statev2.sqlite`.
  - `feat/web-ui-v2` starts **only the pure-blood V2 Web client** — connecting to the live V1 Server via [apps/web/vite.config.ts](../../apps/web/vite.config.ts) single-origin reverse proxy (`COBYTE_SINGLE_ORIGIN_DEV=1` + `COBYTE_PORT=3773`) or native CoByte environment pairing, **never opening or mutating `statev2.sqlite` directly**.
  - Both V1 (`CoByte.exe`) and V2 (pure Web client) share the same event-sourced V1 Server in real time with millisecond synchronization: daily agent workflows run directly in V2, while any V2 HMR reload or in-progress UI debug error falls back instantaneously to the already-open V1 window with **zero interruption to running background agents**.
  - Throughout development against the live V1 Server, V2's new client-only states (multi-session recursive dock tree JSON, `appearanceMode`, and `darkMaterial` preferences) persist in client-side `uiStateStore` / `localStorage` (`cobyte:workspace-dock-layout:v2`, `cobyte:v2-appearance:v1`), guaranteeing **100% Wire Schema compatibility** without restarting V1 Server. Once `feat/web-ui-v2` passes full acceptance and ships, it cleanly replaces V1 in a single upgrade.

---

## 5. Phased Implementation Plan & Acceptance Gates (`feat/web-ui-v2`)

### Phase 1 · Foundation: Material Engine, Unified Equal-Citizen Dock Tree & In-Place `WorkspaceDockShell` Cutover

- **Scope**:
  - Extend `@cobyte/client-runtime/state/workspace-layout` with V2 equal-citizen panel descriptors (`session:<id>`, `session-directory`, `terminal`, `diff`, `preview`, `files`, `settings`, `plugin-dock`), `floats[]`, `directoryMode: 'docked' | 'arc-drawer'`, 5-zone + `14px` root-edge hit-testing helpers, and V2 presets (`underdir`, `standard`, `drawer`, `focus`, `pair`, `wall`).
  - Add client-persisted (`uiStateStore` / `localStorage`, 100% V1 Server wire-compatible) `appearanceMode`, `lightMaterial`, `darkMaterial`, and `glassPerformanceTier` settings with real-time Electron `nativeTheme` + `prefers-color-scheme` day/night auto-follow (`daylight-ice` ↔ `obsidian-aurora` defaults, plus `titanium-obsidian` and `nebula-translucent`).
  - Reshape `apps/web/src/components/workspace/WorkspaceDockShell.tsx` (mounted by `apps/web/src/routes/_chat.tsx`) in-place from `dockview` to V2 `UnifiedDockTree` + zero-unmount Portal host, wire CSS material token sheets, Smart Breathing Seam (`0px` static → `7px` drag gap + `13px` cards + pure-gradient rail), desktop `mica` / `under-window` configuration, and atomically migrate the `dockPanel` (`PluginDockPanelHost`) `ui-slots-v01` anchor in `seam-ledger.json` onto V2's `plugin-dock` pane host while existing chat timeline, status/header, and settings `ui-slots-v01` hosts remain mounted and functional inside V2 portal slots.
- **Acceptance Gates**:
  - Vitest unit coverage for V2 `workspace-layout` tree mutations (split, merge, root-edge full-span, tear-off float, park off-canvas, preset round-trip, corrupt storage fallback).
  - Pure V2 dev client connects cleanly via `COBYTE_SINGLE_ORIGIN_DEV=1 COBYTE_PORT=3773` to a V1 Server protocol baseline with real-time day/night switching and zero `check-seams.ts` or `check-zero-telemetry.ts` violations.

### Phase 2 · Parallel Session Surfaces: Blocks 1–6, 4-Gesture Grammar, Timeline/Status Seam Cutover & Legacy Chrome Deletion

- **Scope**:
  - Implement Zero Independent Window Topbar (`138px` Windows/Linux WCO avoidance, `72px` macOS traffic-light avoidance, `⌘K` palette) and Block 1 `Session Directory` (`220px` `tone-1`, `30px` top search + `32px` footer, 6-state `6px` dot, `440/650/--accent-soft` tiers, dynamic live-only `↳ N · >_ M · 💬 K` expandable child rows, bulk bar, lifecycle menu, `⌘B` / `8px` Arc drawer).
  - Implement Block 2 `36px` trough-free session headers, pruned two micro-menus (`⑂ branch ▾` + 4-row `⋯` including `Note · Servers · Automations ▸`), hover-only stealth capsule (`Park ≠ Destroy`, last-pane Side Chat `parentThreadId` exit), and 3-state Side Chat spatial lifecycle (`onlyIfUnused: true` server-authoritative cleanup).
  - Implement Block 3 zero-DB empty draft state + `160ms` progressive isolation pill strip, Block 4 editorial timeline + `Edit` rows + pinned `25px` Task Progress & separated `PluginApprovalStore` (one-time `[Approve]`/`[Reject]` only) vs `ProviderApprovalDecision` (`[Approve]`/capability-gated `[Always allow ▾]`/`[Decline]`) + Cooldown ribbons, Block 5 Slim Composer + Two-Layer Rich Attachments/Annotations (`refCount`, `×` atomic inline cleanup, 100% V1 Wire Mapping) + Unified 4-Gesture Drag Disambiguation (`.composer-drop-zone` precedence + `Alt` non-interactive exclusion) + 4-in-1 single-column popover (`~260px`, 8 rows, compact `⚡` Fast toggle + `All Models / Model Traits & Parallel ▸` full extended traits), Block 6 `34px` `Terminal` / `Diff` / `Preview` headers, and 5-tier Container Queries (`180px` floor + vertical rail).
  - Atomically migrate the `timelineCard` (`PluginTimelineCardHost`) and `statusBarItem` (`PluginStatusBarStrip`) `ui-slots-v01` anchors in `seam-ledger.json` to their V2 timeline/composer hosts AND delete superseded `apps/web/src/components/Sidebar.tsx` (`AppSidebarLayout.tsx`), `apps/web/src/components/RightPanelTabs.tsx` (`chat/RightPanelSurfaceContent.tsx`), and `apps/web/src/components/ThreadTerminalDrawer.tsx` in the same Phase 2 commit.
- **Acceptance Gates**:
  - Browser tests (`await using screen = await render(...)`) verifying 4 simultaneous live sessions + `Terminal` docked beneath `Session Directory`, zero remount during drag-split/float, `"Park ≠ Destroy"` session retention, separated `PluginApprovalStore` vs `ProviderApprovalDecision` ribbons, plain-text vs UI-object `.composer-drop-zone` drag priority + `refCount`/`×` cleanup, 3-state Side Chat lifecycle, bidirectional focus sync, `check-seams.ts`, `vp run knip:check`, and 10-locale `i18n-check.ts` parity.

### Phase 3 · Ecosystem & Cross-Surface Polish: Block 7 In-Place 7-Category Settings Cutover, Plugin Taming & V1-Compatible Mobile `Stage-Strip`

- **Scope**:
  - Replace `apps/web/src/routes/_chat.settings.tsx`, the 25 legacy settings sub-route files, `SettingsSidebarNav.tsx`, and `CoByteControlCenterModal.tsx` with Block 7 In-Place 7-Category Paper `Settings` (`⌘,` `40px` bar, `[◫ Side-by-Side Appearance]` split toggle, deterministic legacy deep-link/`?scope=`/`#hash`/alias resolver, buttonless Provider/Plugin accordion rows, hover-only project override badges, locked Zero-Telemetry badge, synchronized Cat 6 `PluginApprovalStore` queue) AND atomically migrate the `settingsSection` (`PluginSettingsSidebarGroup`) `ui-slots-v01` anchor in `seam-ledger.json` onto Category 4 (`Plugins & Extensions`) in the same Phase 3 commit.
  - Complete `plugin-dock` material token inheritance and wire the 3 signature micro-interactions (Ink Bloom `300ms`, Card Whisper `200ms`, Aurora Follow `600ms` with `prefers-reduced-motion` compliance).
  - Deliver mobile/remote `Stage-Strip` horizontal droplet session filmstrip in `apps/remote` derived deterministically from V1 Server's synchronized thread shell stream + client-local `cobyte:remote-stage-strip:v1`.
- **Acceptance Gates**:
  - 144Hz frame-pacing check confirming zero real-time `backdrop-filter` resampling on moving drag rails, `T0/T1/T2` degradation verification, zero dead V1 components verified by `vp run knip:check`, legacy settings deep-link/`?scope=`/`#hash`/alias resolution tests, mobile `Stage-Strip` 1:1 session switching test, and full repository gates (`vp fmt`, `vp lint --quiet`, `typecheck`, `check-seams.ts`, `check-zero-telemetry.ts`, `i18n-check.ts`).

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

---

## 7. Finalized V2 Micro-Structure Specification — Blocks 1–7 & Unified 4-Gesture Grammar (Signed Off 2026-12-09)

Because V2 eliminates V1 in-place without a `V1 ⇄ V2` fallback switch, **V2 v1.0 MUST carry 100% of V1's real daily interactive capabilities** while stripping away standalone toolbars, wordy status pills, nested modals, and repetitive trailing buttons (`View Diff ▸`, `Configure ▾`, `Edit`) in favor of **one unified 4-gesture micro-control grammar** over calm paper/mica sheets.

- **Bundled Reference Inventory & Prototypes (In-Repo)**:
  - Complete V1 → V2 Source-Level Control Inventory (`file:line`): [v1-to-v2-full-control-inventory.md](../../openspec/changes/cobyte-web-ui-v2/v1-to-v2-full-control-inventory.md)
  - Spatial Topology, Smart Breathing Seam & `1 Light + 3 Dark` Material Showroom: [09-v2-spatial-material-showroom.html](../../openspec/changes/cobyte-web-ui-v2/prototypes/09-v2-spatial-material-showroom.html)
  - Historical Prototype Evolution Index (`01`–`11`): [prototypes/README.md](../../openspec/changes/cobyte-web-ui-v2/prototypes/README.md)

### 7.1 Unified 4-Gesture Interaction Grammar (Global Micro-Control Law)

Every surface across Blocks 1–7 obeys four invariant micro-interaction laws:

1. **Minimal Resting Beacons**: Resting surfaces show only `6px` status dots, compact `38×38px` square thumbnails / `24px` short pills, or pure symbol+count micro-badges (`↳ 2`, `>_ 1`, `💬 1`), eliminating wordy status pills and repetitive trailing buttons (`View Diff ▸`, `Configure ▾`, `Edit`).
2. **Hover = Detail Preview + Secondary Actions**: Hovering reveals a frosted preview card tailored to the beacon:
   - Imported composer thumbnails / annotation pills: high-res crop + full annotation note + `[↳ Insert at caret] [✎ Edit]`;
   - Timeline `Edit` rows: 6-line inline diff peek;
   - `>_ 1` beacon: 3-line live terminal output tail;
   - `↳ 2` beacon: live subagent status summary;
   - `Queued · N` pill: full queued prompts + `[⚡ Steer]`.
3. **Direct Click = Primary / Edit Action (1-Click)**:
   - Imported composer thumbnail / annotation pill → opens its markup canvas or inline note editor;
   - Sent user prompt text → edits in-place for resend;
   - `Queued · N` pill → pops the latest queued message back into the composer to edit;
   - `Edit` file row → opens that file directly in `Diff`;
   - `>_ 1` / `💬 1` / `↳ N` beacons → opens/restores Terminal, Side Chat, or Subagent view;
   - Anywhere on a Settings Provider or Plugin summary row → expands its inline config accordion.
4. **Drag Disambiguation, Interactive Exclusions, `refCount` & V1 Wire Mapping**:
   - **`Alt + pointerdown` Interactive Exclusion**: `Alt`-body panel dragging triggers **ONLY on non-interactive panel body areas**, explicitly excluding editors/inputs, active text selections, buttons, links, menus, and scrollbars.
   - **Plain-Text Selection Drag (Priority 1)**: Dragging highlighted/selected plain text (native `text/plain` without `application/x-cobyte-v2-object` handle MIME) from messages, code blocks, terminal, or diffs **NEVER** triggers spatial dock splits and **NEVER** converts into a capsule; it **100% preserves native OS plain-text drop at the composer caret** for immediate character editing (converting selected text into a structured citation uses the selection floating bar's `Cite` action).
   - **UI Object Handle Drag (Priority 2)**: Dragging non-text UI objects (`application/x-cobyte-v2-object` from top composer thumbnails/annotation pills, directory session rows, whole `Edit` file rows, subagent rows, or diff gutter handles) prioritizes **Composer Citation/Attachment Drop** whenever the pointer is inside an active `.composer-drop-zone` (overriding panel spatial dock zones); outside `.composer-drop-zone`, it resolves across the 5 spatial dock zones (`float`, `14px` `root-perimeter`, `<= 25%` 4-way split, `> 25%` center hinge).
   - **Reference Counting (`refCount`) & Dangling-Ref Prevention**: Dropping a UI object handle into a sentence creates/links a **Layer-1 Top Source Resource + Layer-2 Inline Caret Reference Pill** keyed by `contextId` (`cobyte-context://` Markdown link via `formatInlineContextReference`). Layer-1's `↳` badge stays lit whenever `countInlineRefs(contextId) >= 1`; pressing `Backspace` on one Layer-2 inline pill removes **ONLY** that inline pointer, decrements `refCount`, and extinguishes `↳` **ONLY when `refCount` reaches `0`**. Clicking `×` on a Layer-1 top source deletes the source attachment/context record **AND atomically removes all linked Layer-2 `cobyte-context://` inline nodes** matching that `contextId` from the composer editor so zero dangling references can be sent or persisted.
   - **100% V1 Wire Mapping (`packages/contracts/src/orchestrationV2.ts:2981-2983` & `packages/contracts/src/composerContext.ts:299-319`)**: Layer-1 uploaded media/files serialize to `attachments[]`; `context` uses `OrchestrationMessageContext` (`{ version: 1, records: [...] }`) containing preview/diff/quote/thread records plus `image`/`file` context records bound to uploaded `attachmentId`s (reusing `useComposerSend.ts` post-upload `attachmentId` rebinding); and Layer-2 inline pills serialize into `text` via `formatInlineContextReference` (`packages/shared/src/composerContextReferences.ts:146-153`) as `cobyte-context://` Markdown links (`[Image: ...; ref=...]` and `<cobyte_context version="1">` belong strictly to the downstream `projectComposerContextForProvider` projection stage at lines `402-435`, never persisted as raw message wire fields), guaranteeing 100% V1 Server schema decoding, V1 Desktop rendering, and lossless two-layer re-hydration on click-to-edit resend.

### 7.2 Zero Independent Window Topbar

- **Standalone Window Toolbar Abolished**: There is zero separate global window topbar. The full window is the equal-citizen split canvas.
- **Native Window-Controls Safe Zones**:
  - Windows / Linux: `138px` top-right native window-controls (WCO) avoidance inset reserved automatically on whichever pane occupies the top-rightmost corner.
  - macOS: `72px` top-left native traffic-light avoidance inset reserved automatically on whichever pane occupies the top-leftmost corner.
- **Global Command Palette**: `⌘K` (`Ctrl+K`) remains the global command launcher across all panes.

### 7.3 Block 1 — Left Session Directory (`220px` Default, `tone-1`, Dockable or `⌘B` / `8px` Arc Drawer)

- **Top (`30px`, `drag-region`)**:
  - Inline search pill (`/` or `⌘P`) filtering projects, titles, and full-text message snippets;
  - Tail-embedded `🖥 N` machine filter is **hidden at `0px` on single-machine setups** and shown only when `>= 2` machines are connected;
  - `+` New Session button (`Shift+Click` splits a new column);
  - Hover-only `◧` collapse-to-Arc-drawer icon (hidden at rest);
  - Adding/cloning projects stays low-frequency (folder drag-drop onto directory, project context menu, or multi-machine menu footer).
- **Middle Tree**:
  - Conditional `Pinned` group (`0px` when empty);
  - Project headers (`▾ name`, hover-only `+` new session, full project right-click context menu);
  - Session rows: `6px` 6-state dot (emerald `running`, ice-blue `thinking`, amber `approval/question`, coral `error`, glowing white `unread completed`, muted gray `idle`) + 3-tier weight (`440` off-canvas / `650` on-canvas / `--accent-soft` `680` single focused row) + tail dynamic symbol badge **`↳ N · >_ M · 💬 K`** shown **ONLY** when live subagents, background processes/scripts, or side chats exist (clicking expands indented child rows directly underneath);
  - Per-project collapsed `▸ Settled · N` section;
  - Conditional `Scratch / No Project` group;
  - `Shift/Ctrl` multi-select bottom bulk bar (`Settle / Archive / Delete`);
  - Full right-click lifecycle menu (`Split right`, `New on branch`, `Pin`, `Settle`, `Snooze`, `Mark unread`, `Rename / F2`, `AI Regenerate title`, `Move project`, `Copy`, `Archive`, `Delete`), preserving a strict boundary from canvas `×` (`Park ≠ Destroy`).
- **Bottom (`32px`)**:
  - Conditional `26px` update-ready or 5s undo pill above the footer (`0px` at rest);
  - Left: `Archive · N` slide-up drawer;
  - Right: 4 ghost icons — `>_` (Terminal), `±` (Diff), `◫` (Layout Presets & PR/Issues launcher), `⚙` (Settings `⌘,`).

### 7.4 Block 2 — Session Column `36px` Trough-Free Header, Pruned 7-Row Menus & Side Chat

- **Single-Session Header (`36px`, `tabs.length === 1`)**:
  - Left: `6px` status dot + `13px` bold title (double-click inline rename; child/side-chat column prepends `← Parent ⁄` breadcrumb) + 1-size-smaller monospace branch trigger `⑂ branch · #PR ✓ ▾`.
  - Right: **100% blank at rest** unless live work or side chat exists, revealing compact symbol badges (`↳ 2`, `>_ 1`, `💬 1`). Column hover fades in `[🔍 Find ⌘F]` (floating non-shifting search pill), `[⋯]`, `[↗ / ↙]`, and `[× Park]`.
- **Multi-Tab Hinge Header (`>= 2` tabs)**:
  - Smoked crystal / water-droplet capsule rail with real-time status dots on background tabs, hover-only tiny `×` on individual tab tails, and drag-tab-to-split;
  - Single active-session `⑂ branch ▾` trigger rendered beside the rail.
- **Pruned Two Micro-Menus (~7 Rows Total, Zero Section Headers, Zero Duplicates)**:
  - Eliminates V1's 15-section persistent `ThreadDetailsPanel` and early 19-row header menus; zero duplicate Rename/Fork/Archive/Lineage/Tasks entries:
  1. **`⑂ branch ▾` (Pure Git Workbench, 3–4 rows)**:
     - Top meta: `Worktree / Local · Copy path`;
     - `N files +X -Y · Open Diff`;
     - `Switch branch ▸` (+ `Move to Worktree` shown only when Local);
     - Side-by-side `[Commit] [Push ↑N]` dual buttons;
     - Conditional `● PR #N · CI state` (`0px` when no PR is linked).
  2. **`⋯` (Editor, Scripts, Thread Utilities & Usage Footnote, 4 compact rows)**:
     - `Open in Cursor (⌘O · ▸)` (local & SSH editors via `OpenInPicker.tsx`);
     - Project scripts (`● dev · Stop` / `▸ Run test` via `ProjectScriptsControl.tsx`);
     - `Note · Servers · Automations ▸` (single clean secondary flyout carrying Thread Note `note`, Dev Servers `servers`, and Thread Automations `automations` from `ThreadDetailsPanel.tsx:296-313`, also reachable via `⌘K` Command Palette);
     - Muted bottom footnote: `Context 42% (84k) · $0.18 ▸` (click for per-model accounting via `TaskAccountingCard`).
- **Side Chat Spatial Lifecycle, Last-Pane Exit & 3-State Concurrency-Safe Close**:
  - Opens as an adjacent right-hand equal-citizen split column (`~58% : 42%`, or hinge-merges into an existing column when `>= 3` columns are already open) marked with a **violet top filament**, header `← Parent ⁄ ● Side Chat · title`, and `[↩ Merge back]` + `[×]`.
  - **Three Triggers**: ① selection floating bar `Ask Side Chat`, ② `/btw` or `/side` slash command, or ③ dedicated `💬` ghost icon just left of the composer `↑` Send button (folds into `+` when column width is `< 340px`).
  - **Last-Remaining-Pane Exit**: `×` is hidden **ONLY on the last remaining primary top-level panel**. If the last remaining docked panel is a Side Chat (or child subagent pane), `×` remains active and navigates/restores that slot back to its `parentThreadId` session (or a clean New Session draft if the parent was deleted) so the user is never trapped and the canvas never empties.
  - **3-State Side Chat Close & Concurrency Safety**: ① Unsent local-only draft discards local state; ② server-created `forkSideChat` thread unmounts from the dock tree and delegates cleanup to V1's server-authoritative `deleteThread({ threadId, onlyIfUnused: true })` (`useRightPanelSurfaceClose.ts:72-84` → `Orchestrator.ts:18479-18490` lock-protected check), preventing accidental deletion if another client concurrently sent a turn; ③ used Side Chat (has messages/runs) parks off-canvas and remains recoverable via the parent header's `💬 N` badge or indented child rows under the parent session in `session-directory`.

### 7.5 Block 3 — New Session Empty Draft State

- **Zero Premature DB Write**: Opening a New Session creates **zero empty DB threads** prior to the first sent message.
- **Clean Paper Center & Bottom-Anchored Composer**: 100% clean paper center (zero logo wall, zero starter prompt cards); the Slim Composer remains anchored at column bottom with zero vertical jump on first send.
- **Draft Header**: Displays `idle dot + New Session · project-name ▾` (clicking `project-name` switches target project; no header branch trigger in draft).
- **Progressive Isolation Pill Strip (`8px` above composer)**:
  - Single-line strip: `🖥 Machine ▾` (`0px` on single-machine setups) + `Local · branch ▾` **OR** `⑂ Worktree ▾` + `base: origin/develop ▾` (supporting `#PR` checkout).
  - Collapses smoothly to `0px` in **`160ms`** on first send.

### 7.6 Block 4 — Messages Timeline & Pinned Bottom Micro-Ribbons

- **User Prompt Blocks**: Left-aligned, avatar-free `--ask-bg` blocks (`> 8` lines auto-fold); top compact `38×38px` thumbs / `24px` annotation pills + inline sentence anchors; **direct click** on prompt text edits in-place for resend; hover reveals top-right pure icons `↩ · ❐`.
- **Read-Only Tool / Thinking Steps vs File-Mutating `Edit` Rows**:
  - Read-only tool calls and thinking blocks fold into **1 summary line** (click expands along a `1.5px` left wire);
  - File-mutating `Edit` rows stay exposed (`Edit File.tsx +34 -12`) with **zero trailing button text** (hover = 6-line inline diff peek, direct click = open file in `Diff`, drag = cite in composer).
- **Assistant Prose & Inline Rich Blocks**:
  - AI prose prints directly onto paper; text selection floats a bar with `Cite` (with inline note box), `Ask Side Chat`, and `Split Subtask`;
  - Hover-only turn-end actions: `❐ · 💬 · ⑂`;
  - Borderless code blocks (`❐`, shell blocks add `▸ Run`);
  - Single-line subagent & `$ai-review` summary rows;
  - `Plan` card with `[✓ Approve & Start Implementation]` automatically returning interaction mode to `Default`;
  - Inline choice cards and `🔒` zero-plaintext `request_secret` cards.
- **Pinned Directly Above Composer (`0px` When Inactive)**:
  1. **`25px` Thread Task Progress Micro-Bar**: `✓ 3/5 · step... [Expand ▴]`, auto-hiding cleanly once all tasks complete;
  2. **`30px` Amber Approval Ribbon (Strictly Separating Two Contracts)** & **Ice-Blue Quota Cooldown Ribbon** (`Switch to fallback / Snooze`):
     - **Control-Plane High-Risk Approval (`PluginApprovalStore`, `BuiltinPluginRuntime.ts:372-388`)**: renders **ONLY one-time `[Approve]` / `[Reject]`** (**NEVER** `Always allow` / session bypass), with 10-min TTL, local main-session-only guard, and synchronized state across active-tab `30px` ribbon, background merged-tab `28px` column-top ribbon, and Settings Category 6 `Privacy & Firewall` queue;
     - **Provider Runtime Tool/Command Approval (`ProviderApprovalDecision`, `ComposerPendingApprovalActions.tsx:29-39`)**: renders **`[Approve]`**, capability-gated **`[Always allow ▾]`** (`acceptForSession` only when supported by that provider), and **`[Decline]`**.

### 7.7 Block 5 — Slim Composer, Two-Layer Rich Attachments/Annotations & 4-in-1 Card

- **Two-Layer Rich Attachment & Annotation Model**:
  - **Layer 1 — Top Compact Source Shelf**: `38×38px` image thumbnails and `24px` Preview / Diff / Quote annotation pills; displays a subtle `↳` badge whenever `countInlineRefs(contextId) >= 1`. Clicking `×` on a Layer-1 top source is the only gesture that deletes the attachment/context record **AND atomically removes all linked Layer-2 `cobyte-context://` inline nodes** for that `contextId` from the composer editor so zero dangling references can be sent or persisted.
  - **Layer 2 — Inline Caret Reference Pills**: Dragging a top source resource or UI object handle (`application/x-cobyte-v2-object`) into `.composer-drop-zone` inserts a `cobyte-context://` inline node bound to `contextId`. Pressing `Backspace` deletes ONLY that inline pointer, decrementing `refCount` while keeping Layer 1 intact (`↳` turns off **ONLY when `refCount` reaches `0`**).
  - **100% V1 Wire Mapping (`packages/contracts/src/orchestrationV2.ts:2981-2983` & `composerContext.ts:299-319`)**: Serializes uploaded media/files to `attachments[]`, structured preview/diff/quote/thread plus `attachmentId`-bound `image`/`file` records to `context: { version: 1, records: [...] }` (reusing `useComposerSend.ts` attachment ID rebinding), and Layer-2 inline pills into `text` via `formatInlineContextReference` (`cobyte-context://` Markdown links; `[Image: ...; ref=...]` and `<cobyte_context>` remain purely in `projectComposerContextForProvider`), ensuring seamless V1 Server & V1 Desktop rendering plus lossless re-hydration on click-to-edit resend.
  - **Hover & Direct Click**: Hover shows high-res preview + full note + `[↳ Insert at caret] [✎ Edit]`; direct click opens the re-editable **Markup Canvas** (boxes, arrows, text, mosaic, undo) for images/screenshots or inline note editor for annotations.
- **Resting Bottom Bar**:
  - Left: `+` (`Upload`, `SnapShot markup`, `Draft Stash`) + `Model ▾` (shows short `Opus 5.5 ▾` at default; appends short non-default suffix such as `· Plan` only when non-default);
  - Right: `💬` Side Chat ghost trigger (folds into `+` below `340px`) + `↑` Send;
  - Context indicator: hidden `< 75%`; at `>= 75%` surfaces amber `78% · Compact`;
  - Preserves `@`, `/`, `$`, `#` inline triggers and `PromptSuggestionControl` (`Tab` accept).
- **Running State Separation**:
  - Separates the `Queued · N` pill cleanly from the `■` Stop button (hover `Queued · N` = full queued prompts + `[⚡ Steer]`; direct click = pops latest queued message back into composer to edit);
  - Typing while running shows `↵ Queue` + `⚡` (`⌘Enter` Steer) + `■` Stop.
- **4-in-1 Single-Column Popover (`~260px`, 8 Rows)**:
  - Replaces the early 3-column model popover and 3-chip footer:
    1. 3–4 starred favorite models (`⌘1..3` hotkeys), with inline primary `Med | High | Max` effort toggle (plus a compact `⚡` Fast toggle when supported by the provider) rendered **ONLY on the selected row**;
    2. **`All Models / Model Traits & Parallel ▸`** (secondary flyout reusing `ProviderModelPicker.tsx` fuzzy search, draft `Shift+Click` parallel launch, **AND 100% of provider-specific extended traits** from `ComposerModelEffort.tsx` & `TraitsPicker.tsx`: `serviceTier`/`fastMode`, `ultracode`, `thinking` boolean, `contextWindow`, and provider `agent` / session options);
    3. Hairline separator;
    4. `Mode (⇧Tab)`: `[Default | Plan]`;
    5. `Collab`: `[Off | Auto | Split]` + `⚙▸` (2nd-level role templates, L0/L1/L2 overrides, and AI Review policy rows);
    6. `Permissions`: `Full Access ▸` (4-tier permission submenu).

### 7.8 Block 6 — Equal-Citizen Auxiliary Panels (`Terminal` · `Diff` · `Preview`) `34px` Trough-Free Headers

- **Terminal (`34px` header)**: Smoked crystal shell tab rail + `+` new shell; hover reveals `Clear · ↗ · ×` (parking keeps PTY process and scrollback buffer alive); selecting error logs floats `↳ Send to session`.
- **Diff (`34px` header)**: Borderless `Uncommitted · N files +X -Y ▾` trigger (hover previews file list; click switches scope or jumps to file); hover reveals `Split ⇄ Unified · ↗ · ×`; clicking gutter `+` on any diff line adds a structured code annotation directly to the active session's composer.
- **Preview (`34px` header)**: `← → ↻` navigation + compact URL pill (`↗` external open) + `✎ Annotate` (DOM/crop markup sent as a Layer-1 annotation to the target session column) + `Viewport ▾` + `×`.

### 7.9 Block 7 — `⌘,` Settings Surface (In-Place Paper Sheet + Left 7 Short Categories) & 100% V1 Coverage Matrix

- **In-Place Paper Presentation & Legacy Deep-Link / Scope / Hash / Alias Resolver**: Opens directly in-place over the right workspace area with **zero dark modal backdrop** (`session-directory` remains visible on the left; `Esc` or `← Back` returns instantaneously). Clicking top-right **`[◫ Side-by-Side Appearance]`** shrinks Settings into a right-hand equal-citizen split column beside live chat/code for real-time material and typography tuning. A deterministic route/deep-link resolver (`_chat.settings.tsx:190-198` replacement) maps all 25 legacy `/settings/<subroute>` paths plus historical aliases (**`integrations` → Category 2 `Models & Agents` Browser & Integrations section**; **`beta` / `labs` → Category 7 `Storage, Diagnostics & Updates` Labs section**) into V2's 7 categories while preserving `?scope=` (and `?project=`, `?machine=`, `?checkout=`, `?environmentId=` scope params, pre-activating the scoped machine/project/worktree override target) and `#hash` control scroll/focus.
- **Single `40px` Top Bar**: `← Back (Esc)` + cross-category fuzzy search (`settingsSearch.ts`) + `[◫ Side-by-Side Appearance]`.
- **Buttonless Rows & Clean Scope Overrides**:
  - Un-overridden form rows show **zero resting `Inherit Global` gray badges**; hovering reveals `Set for project ▾`, and only overridden rows render an ice-blue `Only <project> ×` pill.
  - Provider and Plugin summary rows omit trailing `[Configure ▾]` button boxes — direct click anywhere on the row expands its inline configuration accordion.
- **Left Pure-Text 7 Short Categories (100% Absorbing Legacy 25 Settings Routes + Historical Aliases + 5-Tab `CoByte Control Center` Modal)**:

| V2 Settings Category (`Block 7`)                        | Absorbed V1 Settings Routes & Control Center Tabs (100% Zero-Loss Coverage)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| :------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. General & Workspace**                              | `general` (10-locale language, notifications, confirmations, portable JSON import/export, Windows Defender exclusions, restore defaults), `chat` (send shortcut, rich-text, prompt suggestions, queue/steer, tool visibility, screen reader), `projects` (scoped icon/name/scripts/tracked repos/worktree layout), `source-control` & `diffs` (split/unified diff, auto-pull, merge method, SCM host auth, issue trackers, PR writing & review guides), `worktrees` (directory, origin base, branch naming, auto-cleanup), `keybindings`, `snap-shot`, `archived`.                                                             |
| **2. Models & Agents**                                  | `providers` (per-machine buttonless accordion Provider cards, OAuth / `secretRef` zero-plaintext auth, custom models, star/hide/order, CLI updates, external compaction, usage & text-gen providers), `threads` (default/fallback model+traits, default permissions & env mode, Coordinator role templates `Gemini-Fable-GPT`, AI Review single-pass/deep model bindings, rate-limit auto-resume/snooze, auto-settle), `browser` & historical alias `integrations` (Browser & Integrations: agent browser access, profiles & cookie import, recordings), `scheduled-tasks` (cron/interval/once/webhook tasks & delivery logs). |
| **3. Appearance & Layout**                              | `appearance` (`appearanceMode: system / light / dark`, visual picker cards for `daylight-ice` + `obsidian-aurora` default dark + `titanium-obsidian` + `nebula-translucent`, `Auto/T2/T1/T0` glass performance tier, contrast/opacity fine-tuning, UI/code/prompt/terminal font family & size, word-wrap, `ThemeEditorHost` launcher) + spatial layout presets (`underdir / standard / drawer / focus / pair / wall`).                                                                                                                                                                                                         |
| **4. Plugins & Extensions**                             | Absorbs Control Center `plugins` & `xray`: bundled & Ed25519 signed catalog (buttonless accordion rows for install/enable/revert/uninstall, inline config + Hot Reload, `ui-slots-v01` `PluginSettingsSidebarGroup`), plus `official.context-xray` KPIs & Token Watchdog config.                                                                                                                                                                                                                                                                                                                                               |
| **5. Bots & Remote**                                    | Absorbs Control Center `bots` & `sync` + V1 `access`, `connections`, `tunnel`: official IM channels & NapCatQQ (`SOUL.md`, memory, Decision Gates), Git portable config sync, network exposure, Tailscale HTTPS, WSL backend, Relay Host Gateway / QR pairing, authorized clients, linked environments, load balancing, PR routing, and detached external tunnel (Hysteria2/frpc bundle).                                                                                                                                                                                                                                      |
| **6. Privacy & Firewall**                               | Immutable **Zero-Telemetry Locked Badge** (brand guarantee, never a toggle), **Egress Guard L1 Firewall** + `Run EgressProof`, **10-min TTL Privileged `PluginApprovalStore` Queue** (one-time `[Approve]` / `[Reject]` only — never `Always allow`, synchronized on the same server `requestId` with active-tab `30px` composer-top and background merged-tab `28px` column-top ribbons) & tamper-evident hash-chained audit log.                                                                                                                                                                                             |
| **7. Storage, Diagnostics & Updates**                   | Absorbs Control Center `import` + V1 `maintenance`, `storage`, `diagnostics`, `about`, `open-source-licenses`, `labs` & historical alias `beta` (Labs section): background activity profile, keep-awake, SQLite reclaim, artifact/log retention, live CPU/RAM/process tree & local span diagnostics, version & Stable/Beta/Nightly/Internal update tracks, Quick Local Update, CLI command, open-source licenses, reopen `/welcome`, and signed read-only legacy workspace importer (`~/.cobyte/`).                                                                                                                            |
| **Standalone System Guards (Kept Outside Split Panes)** | `/welcome` (`FirstRunGate.tsx`), `/pair` (`PairingRouteSurface.tsx`), `/connect-agent` (`ConnectAgentSurface.tsx`), `ThemeEditorHost.tsx`, `LegacyMigrationStartupPrompt.tsx`, `AddProjectToMachineDialog.tsx`, `WorktreeLayoutApprovalDialogHost.tsx`, `SshPasswordPromptDialog.tsx`, `ConfirmDialogHost.tsx`, `ConnectDeviceApprovalCoordinator.tsx`, `ExternalTunnelAlertBanner.tsx`, `WindowsDefenderExclusionsPrompt.tsx`.                                                                                                                                                                                                |

### 7.10 Resolution of Former Open UX Micro-Decisions (100% Signed Off & Locked 2026-12-09)

All three former open UX micro-decisions from earlier drafts are finalized and locked — zero open options remain:

1. **`⌘,` Settings Presentation** → **Locked to Block 7 In-Place Paper Sheet + Left 7 Short Categories**: opens in-place over the right workspace with no dark modal backdrop (keeping `session-directory` visible), resolves all 25 legacy `/settings/<subroute>` paths + `?scope=` / `#hash` + historical aliases (`integrations`, `beta`/`labs`), and provides `[◫ Side-by-Side Appearance]` to shrink into a right split column beside live chat/code.
2. **Session Details & Git Workbench Placement** → **Locked to Block 2 Pruned Two Micro-Menus (~7–8 rows total)**: zero persistent details sidebar and zero 19-row mega-popover; `⑂ branch ▾` (3–4 rows pure Git) + `⋯` (4 compact rows: Editor, Scripts, `Note · Servers · Automations ▸`, Usage footnote) + live header badges (`↳ 2`, `>_ 1`, `💬 1`) + composer-pinned `25px` Task Progress micro-bar.
3. **Model + Reasoning Effort + Mode + Collab + Permissions Grouping** → **Locked to Block 5 4-in-1 Single-Column Popover (`~260px`, 8 rows)**: single `Model ▾` resting trigger (with short non-default suffix like `· Plan`) showing inline primary `Effort` (+ compact `⚡` Fast toggle when supported) on the selected row and exposing 100% of extended provider traits under `All Models / Model Traits & Parallel ▸`.
