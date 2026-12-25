<script setup lang="ts">
import { useId } from 'vue'
import './optics.css'

const surf = useId()
const skim = useId()
</script>

<template>
  <div class="ft-field" aria-hidden="true">
    <div class="plume blue" /><div class="plume violet" /><div class="plume rose" />
    <svg viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" fill="none">
      <defs>
        <linearGradient :id="surf" x1="0" y1="0" x2=".8" y2=".9">
          <stop stop-color="var(--ft-prism)" stop-opacity=".36" /><stop offset=".42" stop-color="var(--ft-edge)" stop-opacity=".58" />
          <stop offset=".72" stop-color="var(--ft-haze)" stop-opacity=".25" /><stop offset="1" stop-color="var(--ft-beam)" stop-opacity=".48" />
        </linearGradient>
        <linearGradient :id="skim"><stop stop-color="var(--ft-edge)" stop-opacity=".04" /><stop offset=".42" stop-color="var(--ft-edge)" stop-opacity=".8" /><stop offset="1" stop-color="var(--ft-edge)" stop-opacity=".1" /></linearGradient>
      </defs>
      <g class="crest" :stroke="`url(#${skim})`">
        <path d="M-185 683C340 324 463 1143 1160 854S1584 59 1832 223V1210H-200Z" :fill="`url(#${surf})`" stroke-width="2" />
        <path d="M-160 694C280 368 435 1160 1168 865S1569 122 1814 221" />
      </g>
      <path d="M412-80C941 256 1373-73 1446 363S1758 818 1840 785V-250H422Z" :fill="`url(#${surf})`" opacity=".45" :stroke="`url(#${skim})`" />
    </svg>
  </div>
</template>

<style scoped>
.ft-field { position: fixed; inset: 0; z-index: -1; overflow: hidden; pointer-events: none; background: var(--ft-canvas); transition: background .5s; }
.plume, svg, .ft-field::after { position: absolute; }
.plume { border-radius: 50%; filter: blur(62px); opacity: .7; animation: drift 16s ease-in-out infinite alternate; }
.blue { width: 82vw; height: 89vh; top: -46vh; left: -23vw; background: radial-gradient(ellipse, var(--ft-beam), transparent 70%); }
.violet { width: 75vw; height: 91vh; bottom: -41vh; left: -10vw; background: radial-gradient(ellipse, var(--ft-haze), transparent 70%); animation: drift 19s -9s ease-in-out infinite alternate-reverse; }
.rose { width: 82vw; height: 88vh; top: -28vh; right: -28vw; background: radial-gradient(ellipse, var(--ft-prism), transparent 70%); animation: drift 14s -7s ease-in-out infinite alternate; }
svg { width: 100%; height: 100%; inset: 0; opacity: .92; }
.crest { transform-origin: 50% 60%; animation: swell 20s ease-in-out infinite alternate; }
:global([data-theme='dark'] .ft-field svg) { opacity: .37; }
.ft-field::after { content: ''; inset: 0; opacity: .035; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='168' height='168'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.87' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Cpath filter='url(%23n)' opacity='.86' d='M0 0h168v168H0z'/%3E%3C/svg%3E"); }
@keyframes drift { to { transform: translate(13vw, 12vh) scale(1.14); } }
@keyframes swell { to { transform: scale(1.09) skewY(-7deg) translateY(-6%); } }
@media (prefers-reduced-motion: reduce) { .plume, .crest { animation: none; } }
@media (prefers-reduced-transparency: reduce), (forced-colors: active) { .ft-field { display: none; } }
</style>
