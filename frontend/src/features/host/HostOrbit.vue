<template>
  <svg class="hd-orbit" viewBox="0 0 480 300" fill="none" aria-hidden="true" focusable="false">
    <defs>
      <radialGradient id="hd-aura">
        <stop stop-color="#8a9bff" stop-opacity=".55" />
        <stop offset="1" stop-color="#79bfff" stop-opacity="0" />
      </radialGradient>
      <linearGradient id="hd-wing" x1="142" y1="116" x2="299" y2="160" gradientUnits="userSpaceOnUse">
        <stop stop-color="#b5ebff" /><stop offset=".44" stop-color="#63c2ff" /><stop offset="1" stop-color="#6278ff" />
      </linearGradient>
      <linearGradient id="hd-fold" x1="239" y1="112" x2="211" y2="218" gradientUnits="userSpaceOnUse">
        <stop stop-color="#2149cb" /><stop offset=".55" stop-color="#4557e6" /><stop offset="1" stop-color="#98adff" />
      </linearGradient>
      <linearGradient id="hd-hull" x1="267" y1="58" x2="318" y2="231" gradientUnits="userSpaceOnUse">
        <stop stop-color="#a9edff" /><stop offset=".37" stop-color="#538aff" /><stop offset=".71" stop-color="#4659f4" /><stop offset="1" stop-color="#9864fb" />
      </linearGradient>
      <radialGradient id="hd-pearl" cx=".37" cy=".26" r=".8">
        <stop stop-color="#f1feff" /><stop offset=".38" stop-color="#9cb9ff" /><stop offset=".83" stop-color="#6c69ef" /><stop offset="1" stop-color="#aab6ff" />
      </radialGradient>
    </defs>
    <ellipse cx="240" cy="154" rx="209" ry="144" fill="url(#hd-aura)" />
    <g stroke="currentColor" stroke-width="1" transform="rotate(-19 240 150)">
      <ellipse cx="240" cy="150" rx="215" ry="104" opacity=".14" />
      <ellipse cx="240" cy="150" rx="180" ry="84" opacity=".3" />
      <ellipse cx="240" cy="150" rx="148" ry="65" opacity=".26" stroke-dasharray="2 6" />
    </g>
    <path d="M26 209c38 23 115 26 134-7 13-24-22-41-32-20-17 37 43 58 104-1" stroke="currentColor" stroke-width="2" stroke-dasharray="3 8" stroke-linecap="round" opacity=".62" />
    <g fill="url(#hd-pearl)">
      <circle cx="87" cy="136" r="9" /><circle cx="381" cy="179" r="6" /><circle cx="296" cy="239" r="4" />
    </g>
    <path d="M150 50q0 14 13 14-13 0-13 14 0-14-13-14 13 0 13-14Zm225 53q0 11 11 11-11 0-11 11 0-11-11-11 11 0 11-11ZM84 195q0 7 7 7-7 0-7 7 0-7-7-7 7 0 7-7Z" fill="currentColor" opacity=".64" />
    <g class="hd-plane" stroke-linejoin="round">
      <path d="M132 122 336 53q8-3 6 6l-55 157q-2 6-8 2l-47-32-28 28q-4 4-6-3l-12-55-54-25q-10-5 0-9Z" fill="#4b61f0" stroke="#eefaff" stroke-width="3" />
      <path d="M132 122 336 53q4-1 5 1L186 156l-54-25q-10-5 0-9Z" fill="url(#hd-wing)" />
      <path d="M186 156 341 54 214 173l-13 43q-2 0-3-5Z" fill="url(#hd-fold)" />
      <path d="m201 216 13-43 18 13-28 28Z" fill="#3745be" />
      <path d="M210 170 341 54q2 1 1 5l-55 157q-2 6-8 2Z" fill="url(#hd-hull)" />
      <path d="m210 170 131-116-104 135-27-19ZM129 127l199-70-148 53Z" fill="#e3f9ff" opacity=".23" />
      <path d="M185 156 338 56 210 170l-9 43m9-43 72 49" stroke="#e3f6ff" stroke-opacity=".72" stroke-width="1.35" />
      <path d="M245 122 323 68" stroke="#fff" stroke-width="2" opacity=".82" stroke-linecap="round" />
    </g>
  </svg>
</template>
