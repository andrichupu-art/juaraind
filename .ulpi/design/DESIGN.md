---
project: Juara Admin
register: product
aesthetic_direction: Swiss / grid
color_strategy: restrained
design_system: Existing Juara Admin vanilla HTML/CSS primitives
design_variance: 3
motion_intensity: 1
visual_density: 6
---

# Locked Design Language

## Design Read

Operational clarity over novelty: a disciplined grid makes email operations and service health easy to scan.

The existing application is a static HTML/CSS product with established components and brand styling. Preserve that system rather than adding a framework or re-creating another component library.

## Signature

Use compact, ruled metric rows with a single gold threshold marker. The monitoring surface should feel like an instrument panel, not a collection of decorative cards.

Every screen must read as the same product if placed side by side.

## Color (locked)

Existing brand tokens are retained to preserve product continuity. The warm canvas is an existing brand choice, not a new neutral recommendation.

| role | OKLCH (approx.) | hex | use |
|------|----------------|-----|-----|
| background | `oklch(90% 0.035 82)` | `#E8DDC7` | app canvas |
| surface | `oklch(100% 0 0)` | `#FFFFFF` | panels and controls |
| elevated | `oklch(96% 0.018 245)` | `#F1F4F8` | subtle row emphasis |
| text | `oklch(21% 0.035 255)` | `#101B2C` | primary text |
| muted | `oklch(49% 0.045 255)` | `#5A6B82` | supporting text |
| border | `oklch(91% 0.018 245)` | `#D9E3EF` | dividers |
| accent | `oklch(32% 0.08 255)` | `#1B3A66` | primary action, links |
| success | `oklch(64% 0.16 155)` | `#17B26A` | healthy state |
| warning | `oklch(63% 0.09 63)` | `#BE8146` | approaching limit |
| danger | `oklch(60% 0.19 25)` | `#E5484D` | critical/error state |
| info | `oklch(65% 0.12 235)` | `#2E9BD6` | informational state |

Contrast checks against white (sRGB relative luminance): text `#101B2C` ≈ 17:1; muted `#5A6B82` ≈ 5.3:1; accent `#1B3A66` ≈ 11:1. All pass WCAG AA for normal text. Gold and semantic colors are status accents and must not be used as small text on white without a dark text treatment.

## Type (locked)

| role | family | use | notes |
|------|--------|-----|-------|
| display | Sora | page and section headings | existing face, semibold/bold |
| body | Plus Jakarta Sans | labels, prose, controls | existing face |
| utility | system monospace stack | usage values, timestamps, identifiers | existing `--mono` |

## Scales (locked)

- Spacing: existing 4px rhythm (`4, 8, 12, 16, 20, 24, 32, 40, 48`).
- Radius: existing compact scale (`8, 10, 12, 16px`); do not introduce pill cards.
- Motion: 100ms state feedback, 200ms transitions; restrained ease-out; no bounce. Honor `prefers-reduced-motion`.
- Focus: existing 3px sky outline with 2px offset.

## Voice

- Register: direct, calm, technical Indonesian.
- Action vocabulary: `Muat ulang`, `Terhubung`, `Belum dikonfigurasi`, `Gagal memuat`.
- State copy explains what is missing and the next safe action. Never claim a quota is guaranteed if the provider API does not expose it.
