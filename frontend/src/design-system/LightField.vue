<script setup lang="ts">
import { useId } from 'vue'
import './optics.css'

const surf = useId()
const skim = useId()
</script>

<template>
  <div class="ft-field" aria-hidden="true">
    <svg viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" fill="none">
      <defs>
        <linearGradient :id="surf" x1="0" y1="0" x2=".8" y2=".9">
          <stop stop-color="var(--ft-prism)" stop-opacity=".36" /><stop offset=".42" stop-color="var(--ft-edge)" stop-opacity=".58" />
          <stop offset=".72" stop-color="var(--ft-haze)" stop-opacity=".25" /><stop offset="1" stop-color="var(--ft-beam)" stop-opacity=".48" />
        </linearGradient>
        <linearGradient :id="skim"><stop stop-color="var(--ft-edge)" stop-opacity=".04" /><stop offset=".42" stop-color="var(--ft-edge)" stop-opacity=".8" /><stop offset="1" stop-color="var(--ft-edge)" stop-opacity=".1" /></linearGradient>
      </defs>
      <g :stroke="`url(#${skim})`">
        <path d="M-185 683C340 324 463 1143 1160 854S1584 59 1832 223V1210H-200Z" :fill="`url(#${surf})`" stroke-width="2" />
        <path d="M-160 694C280 368 435 1160 1168 865S1569 122 1814 221" />
      </g>
      <path d="M412-80C941 256 1373-73 1446 363S1758 818 1840 785V-250H422Z" :fill="`url(#${surf})`" opacity=".45" :stroke="`url(#${skim})`" />
    </svg>
  </div>
</template>

<style scoped>
/* The glass panels sample this entire field. Keep the caustics in front of the
   glass and model the soft falloff here without moving full-window filters. */
.ft-field {
  position: fixed; inset: 0; z-index: -1; overflow: hidden; pointer-events: none; contain: paint;
  background-color: var(--ft-canvas); transition: background-color .5s;
  background-image:
    radial-gradient(ellipse 47% 54% at 94% 21%, color-mix(in srgb, var(--ft-prism) 59%, transparent), color-mix(in srgb, var(--ft-prism) 23%, transparent) 56%, transparent),
    radial-gradient(ellipse 46% 55% at 35% 101%, color-mix(in srgb, var(--ft-haze) 59%, transparent), color-mix(in srgb, var(--ft-haze) 23%, transparent) 56%, transparent),
    radial-gradient(ellipse 47% 53% at 18% -1%, color-mix(in srgb, var(--ft-beam) 59%, transparent), color-mix(in srgb, var(--ft-beam) 23%, transparent) 56%, transparent);
}
svg, .ft-field::after { position: absolute; inset: 0; }
svg { width: 100%; height: 100%; opacity: .92; }
:global([data-theme='dark'] .ft-field svg) { opacity: .37; }
.ft-field::after { content: ''; inset: 0; opacity: .035; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='168' height='168'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.87' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Cpath filter='url(%23n)' opacity='.86' d='M0 0h168v168H0z'/%3E%3C/svg%3E"); }
@media (prefers-reduced-motion: reduce) { .ft-field { transition: none; } }
@media (prefers-reduced-transparency: reduce), (forced-colors: active) { .ft-field { display: none; } }
</style>
