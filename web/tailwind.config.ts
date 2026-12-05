import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./src/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        paper: "#d8d7d0",
        paperDeep: "#c9c8c0",
        ink: "#121212",
        signal: "#c4161c",
        blueprint: "#0c2152",
        blueprintLine: "#2b4a94",
        exit: "#4f8f82",
        borrow: "#5bc46b",
        coin: "#f7c948",
        door: "#dcf0f2",
      },
      fontFamily: {
        display: ["Anton", "Impact", "Haettenschweiler", "sans-serif"],
        sans: ["Archivo Variable", "Archivo", "Helvetica Neue", "Arial", "sans-serif"],
        mono: ["JetBrains Mono Variable", "ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
        pixel: ["Silkscreen", "ui-monospace", "monospace"],
        slab: ["Alfa Slab One", "Rockwell", "serif"],
      },
      boxShadow: {
        hard: "4px 4px 0 0 #121212",
        hardLg: "7px 7px 0 0 #121212",
      },
    },
  },
  plugins: [],
};

export default config;
