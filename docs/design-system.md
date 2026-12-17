# Design system

Batmail looks calm on purpose. Mail is the content, so the interface stays
quiet around it: neutral surfaces, a single accent colour, rounded panels,
clear type and short, gentle motion.

The tokens are CSS variables in `src/app/globals.css`. Tailwind reads them,
so every component uses classes such as `bg-card`, `text-muted-foreground`,
`rounded-panel`, `shadow-raised` or `duration-(--motion-base)`. Components
don't use raw colours, sizes or timings of their own. The shared building
blocks are in `src/components/ui/`.

## Layout

The signed-in app has three parts:

- **Canvas.** The sidebar sits directly on the canvas, the slightly warm grey
  behind everything.
- **Content panel.** A white panel (dark grey in the dark theme) holds the top
  bar and the page.
- **Cards.** In the mailbox, the reading pane is a card inside the content
  panel. Its leading top corner is rounded towards the list.

The sidebar's current address or label merges into the content panel. It
takes the panel's colour and has curved corners above and below it.

The layout changes with the screen width:

| Width            | Layout                                                                 |
| ---------------- | ---------------------------------------------------------------------- |
| from 1280 px     | Sidebar, list and reading pane. The split is resizable and remembered. |
| 768 to 1279 px   | Sidebar (it collapses to a rail of icons), list and reading pane.      |
| below 768 px     | One pane at a time. The sidebar opens as a sheet and Compose floats.   |

Every control is at least 44 × 44 CSS pixels on touch screens. Layouts use
logical properties (`ps`, `me`, `start`, `end`), so they mirror correctly in
right-to-left languages.

### Setup

The guided setup has a layout of its own, without the sidebar:

- **Top bar.** The logo, the steps and the account button, with a thin
  progress line under them. From 1280 px every step is named. From 768 px only
  the current one is. A phone shows "Step 1 of 3" and the step's name.
- **Page.** One centred column, up to 768 px wide. It scrolls between the bars.
- **Actions** end each step: Back, then Continue. The first step has no Back.
- **After the last step** the setup is done. "Make it yours" follows in the
  same layout, without the steps and the progress line.
- **Footer.** It stays in view and holds the copyright, the privacy line and
  the links.

Choices are cards with a hidden radio button. The chosen card takes the
`brand` edge, the `brand-soft` fill and a check mark, so colour is never the
only sign.

### Mailbox

**Top bar**, left to right:

- The folder tabs: Inbox, Sent and Drafts with their counts. Starred, Archive,
  Spam and Trash are in a More menu. When one of them is open, the More tab
  shows its name.
- Search.
- Compose.
- The account button.

**Search** starts as an icon. Focus it, or press `/`, and it opens into a
field over the tabs. While the field is empty it lists the search operators,
and choosing one inserts it.

**Account button.** The top bar's `account` slot holds the account button. By
default it is a neutral figure with the account menu. The slot takes any other
element or avatar.

**List**, from top to bottom:

- A chip for the address scope, and the search filters.
- A toolbar with select all, the All / Unread switch, check for missed mail
  and refresh.
- Date headings: Today, Yesterday, This week, This month, then each earlier
  month. Each heading stays at the top while its mail scrolls under it.

**Rows.** Each row shows a tinted avatar with the sender's initials, the
sender, the time, then the subject and a one-line preview. A dot marks unread
mail. Markers show attachments, labels and the address the mail came to. The
star appears on hover, or always when the message is starred.

**Reading pane**, from top to bottom:

- The position in the list ("3 of 120") with newer and older arrows.
- The message actions: star, archive or move to inbox, spam, trash, labels
  and more.
- The subject, then the sender block: avatar, name, address, recipients, and
  the full date with a relative time.
- The sanitized body frame and the attachments.
- A reply box, then Reply, Reply all, Forward and Mark as unread.

**Sidebar**, from top to bottom:

- The logo and the collapse button.
- Finish setup, when the guided setup isn't done.
- The domain selector: all domains, or one domain.
- That domain's addresses: the display name over the address, with the unread
  count.
- Labels.
- The archived domains, collapsed.

**Sidebar footer.** It is fixed at the bottom and holds icon buttons for the
admin areas, each with a tooltip and an accessible name. The sidebar registry
(`src/components/shell/sidebar-registry.tsx`) lists the entries and decides
where each one goes: `footer: "bar"` puts it in the row, and `footer: "more"`
puts it in the More menu. On the collapsed rail, every admin area is in More.

## Colour

Both themes meet WCAG 2.2 AA. Text and its background reach at least 4.5:1,
and the controls' edges and focus rings reach at least 3:1. The system theme
follows the operating system's setting. The end-to-end tests run axe against
every screen.

| Token                   | Light     | Dark      | Use                                       |
| ----------------------- | --------- | --------- | ----------------------------------------- |
| `canvas`                | `#f6f6f3` | `#111113` | Behind the panels; the sidebar            |
| `background`            | `#ffffff` | `#18181b` | The content panel                         |
| `foreground`            | `#1b1b1f` | `#ededef` | Body text                                 |
| `card`                  | `#ffffff` | `#1f1f23` | Cards, the reading pane                   |
| `popover`               | `#ffffff` | `#222226` | Menus, popovers                           |
| `primary`               | `#26262b` | `#ededef` | Main buttons (Compose, Send)              |
| `primary-foreground`    | `#ffffff` | `#18181b` | Text on primary                           |
| `secondary`, `muted`    | `#f0f0ec` | `#26262b` | Quiet fills, chips, switches              |
| `well`                  | `#f0f0ec` | `#34343c` | Values to copy, such as DNS records       |
| `muted-foreground`      | `#5f5f66` | `#a3a3ab` | Secondary text                            |
| `accent`                | `#efeffa` | `#262740` | Hovered and selected items in menus       |
| `brand`                 | `#4b50d8` | `#a3a6ff` | The accent: unread dots, the current step |
| `brand-soft`            | `#ececfb` | `#2a2b4a` | Unread count badges, Finish setup         |
| `brand-soft-foreground` | `#2f33a8` | `#d4d5ff` | Text on `brand-soft`                      |
| `destructive`           | `#b02923` | `#ff958c` | Deleting, errors                          |
| `success`               | `#176a3e` | `#5ed39a` | Verified, delivered, checked              |
| `warning`               | `#86500a` | `#f2b550` | Needs attention                           |
| `star`                  | `#b7791f` | `#f5c04a` | The star icon (an icon colour only)       |
| `border`                | `#e6e6e1` | `#2c2c31` | Dividers, card edges                      |
| `border-strong`         | `#d4d4ce` | `#3a3a41` | Hovered edges                             |
| `input`                 | `#8c8c93` | `#6e6e77` | Form field edges                          |
| `ring`                  | `#4b50d8` | `#a3a6ff` | Focus rings                               |

Avatar tints (`--avatar-1-bg` to `--avatar-6-fg`) give each sender a steady
colour, picked from the address. Every pair reaches at least 6:1. DNS record
types (CNAME, MX) borrow two of them, so each type has its own colour.

When the operating system asks for more contrast, borders, muted text and the
focus ring get stronger.

## Type

Batmail uses Figtree, a variable sans-serif, which ships with the app.
Tailwind's own scale (`text-xs` 12 px, `text-sm` 14 px, `text-base` 16 px)
covers forms and small print. These sizes are added for the app:

| Class           | Size  | Use                                           |
| --------------- | ----- | --------------------------------------------- |
| `text-overline` | 11 px | Uppercase section labels and date headings    |
| `text-ui`       | 14 px | Controls                                      |
| `text-body`     | 15 px | List rows, plain-text mail                    |
| `text-tab`      | 17 px | Folder tabs                                   |
| `text-title`    | 22 px | List titles, smaller subjects                 |
| `text-display`  | 30 px | Page headings, the open message's subject     |

Unread rows use bold for the sender and the subject. Read rows use the
regular weight.

## Spacing, radii, elevation

- **Spacing** follows Tailwind's 4 px steps. A mail row's vertical padding is
  `--mail-row-py`: 14 px normally, 6 px when the list is set to Compact.
- **Radii** start from `--radius` (10 px): `rounded-lg` 10 px, `rounded-xl`
  14 px, `rounded-2xl` 18 px, `rounded-3xl` 24 px. Panels use `rounded-panel`
  (28 px). Buttons, chips and tabs are pills.
- **Elevation** has three steps:
  - `shadow-raised` for the selected tab and segment;
  - `shadow-overlay` for menus, popovers and toasts;
  - `shadow-floating` for dialogs, the compose window and the floating Compose
    button.

  The dark theme makes up for the weaker shadows with a hairline edge.
- **Focus** is a solid 2 px ring in the `ring` colour, shown for keyboard
  focus only.
- **Icons** come from Lucide, sized with `size-icon-xs` (14 px) to
  `size-icon-xl` (24 px). Most controls use 16 or 18 px.

## Motion

| Token              | Value                            | Use                                     |
| ------------------ | -------------------------------- | --------------------------------------- |
| `--motion-instant` | 100 ms                           | Tiny state changes                      |
| `--motion-fast`    | 150 ms                           | Hover, press, colour changes            |
| `--motion-base`    | 200 ms                           | Menus, the tab indicator, switches      |
| `--motion-slow`    | 280 ms                           | Dialogs, sheets, panes, compose         |
| `ease-standard`    | `cubic-bezier(0.2, 0, 0, 1)`     | Things that move or resize              |
| `ease-enter`       | `cubic-bezier(0.16, 1, 0.3, 1)`  | Things arriving                         |
| `ease-exit`        | `cubic-bezier(0.4, 0, 1, 1)`     | Things leaving                          |
| distances          | 4, 8, 16 px                      | How far something travels as it appears |

What moves, and how:

- **Press.** Buttons shrink to 97% while pressed. Hovered items change colour
  over `--motion-fast`.
- **Overlays.** Dialogs and sheets fade and rise a short way. Menus and
  popovers fade and grow from 97% towards their trigger. They leave faster
  than they arrive.
- **Tabs.** The folder tabs' indicator slides to the current tab. The All /
  Unread switch slides the same way.
- **Messages.** Opening a message fades the reading pane in with a short rise
  (`animate-pane-in`). The selected row takes its fill over `--motion-fast`.
- **New mail.** New mail fades in where it lands. Only opacity and a small
  rise change, so nothing else in the list moves, and the reader keeps their
  scroll position and selection.
- **Compose.** The window rises from the bottom edge. Minimising and restoring
  ease its size. Expanding zooms it in a little.
- **Pages.** Moving between mail, setup and admin fades the content in
  (`animate-area-in`).
- **Loading.** Toasts slide in. Loading placeholders shimmer.
- **Content that changes in place** (the sidebar's addresses when the domain
  changes, a chip's text) is revealed from the top rather than faded, so its
  colours always meet their contrast (`animate-swap-in`).

Animations change opacity, transforms and clipping only, never layout, so nothing
jumps. When the operating system asks for reduced motion, every duration and
distance drops to zero: changes happen at once, and placeholders stop
shimmering.

## The mark and the logo

The mark is a lowercase "b" whose bowl is a sealed envelope: the flap is cut
into the bowl as a "V". It is white on a rounded tile with a blue gradient,
deep indigo at the bottom left to bright blue at the top right, and it looks
the same in light and dark themes. It is drawn in
`src/components/brand/mark-art.ts`, which is the one source for:

- `BrandMark` in `src/components/brand/logo.tsx`: the phone top bar, the
  setup header on narrower screens and the empty states;
- the favicon and the app icons in `public/`;
- the mark files in `docs/brand/`.

The full logo is the word "batmail" in lowercase. Its "b" is the mark's own,
the stem and the envelope bowl without the tile, and the other letters are
rounded strokes of the same weight. It takes the text colour, so it reads in
both themes. It is drawn in `src/components/brand/wordmark-art.ts`, which is
the one source for `BrandLogo` (the sidebar, the sign-in page and the setup
header on wide screens) and the logo files.

`docs/brand/` holds the mark (SVG and a 1024-pixel PNG) and the full logo for
light backgrounds (`batmail-logo.svg`) and dark ones (`batmail-logo-dark.svg`).
`npm run icons` (`scripts/generate-icons.ts`) draws the icons and these files
again after a change.
