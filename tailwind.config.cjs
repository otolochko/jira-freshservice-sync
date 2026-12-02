/**
 * Tailwind build config for the dashboard.
 * Colors are theme-aware CSS variables (Vercel Geist-style palette) so the
 * existing utility classes (slate-*, blue-*, emerald-* ...) swap between the
 * dark and light themes via the `dark` / `light` class on <html>.
 */
const plugin = require('tailwindcss/plugin');

const hex = (h) => {
  const n = parseInt(h.replace('#', ''), 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
};

// shade -> [dark, light]
// Neutral grays, blue, green, red and amber follow the Vercel Geist palette;
// orange (Freshworks) and purple keep their earlier values.
const palettes = {
  slate: {
    50: ['#FAFAFA', '#0A0A0A'], 100: ['#EDEDED', '#171717'], 200: ['#E0E0E0', '#262626'],
    300: ['#C7C7C7', '#404040'], 400: ['#A1A1A1', '#666666'], 500: ['#878787', '#737373'],
    600: ['#454545', '#A8A8A8'], 700: ['#2E2E2E', '#E3E3E3'], 800: ['#1F1F1F', '#F2F2F2'],
    900: ['#0A0A0A', '#FFFFFF'], 950: ['#000000', '#FAFAFA'],
  },
  blue: {
    300: ['#8CC4FF', '#0058C9'], 400: ['#52A8FF', '#0068D6'], 500: ['#0A72EF', '#0068D6'],
    600: ['#006EFE', '#006BFF'], 950: ['#071A33', '#EAF4FF'],
  },
  emerald: {
    300: ['#8FD9A3', '#0E5F27'], 400: ['#62C073', '#107D32'], 500: ['#45A557', '#28A948'],
    600: ['#2E8B43', '#1A7F37'], 950: ['#0B2412', '#E9F8EC'],
  },
  rose: {
    300: ['#FF9592', '#A3242A'], 400: ['#FF6166', '#CA2A30'], 500: ['#E5484D', '#E5484D'],
  },
  amber: {
    200: ['#FFE3A8', '#6E3700'], 300: ['#FFCA6B', '#8A4300'], 400: ['#F1A10D', '#AA4D00'],
    500: ['#FFB224', '#F5A623'],
  },
  orange: {
    300: ['#FEC57B', '#A54800'], 400: ['#FAA53D', '#A54800'], 500: ['#E56910', '#E56910'],
    600: ['#C25100', '#C25100'],
  },
  purple: {
    400: ['#9F8FEF', '#6E5DC6'], 500: ['#8270DB', '#8270DB'], 600: ['#6E5DC6', '#5E4DB2'],
  },
};
palettes.indigo = palettes.purple;

const colors = {};
const vars = { dark: {}, light: {} };
for (const [name, shades] of Object.entries(palettes)) {
  if (name === 'indigo') continue;
  colors[name] = {};
  for (const [shade, [d, l]] of Object.entries(shades)) {
    colors[name][shade] = `rgb(var(--c-${name}-${shade}) / <alpha-value>)`;
    vars.dark[`--c-${name}-${shade}`] = hex(d);
    vars.light[`--c-${name}-${shade}`] = hex(l);
  }
}
colors.indigo = colors.purple;

const semantic = {
  dark: {
    '--canvas': '0 0 0', '--card': '10 10 10', '--fg': '237 237 237',
    '--hairline': '255 255 255 / 0.13', '--focus': '82 168 255', '--scrim': '0 0 0 / 0.7',
    '--scroll-thumb': '46 46 46', '--scroll-thumb-hover': '69 69 69',
  },
  light: {
    '--canvas': '250 250 250', '--card': '255 255 255', '--fg': '23 23 23',
    '--hairline': '0 0 0 / 0.09', '--focus': '0 107 255', '--scrim': '0 0 0 / 0.4',
    '--scroll-thumb': '201 201 201', '--scroll-thumb-hover': '143 143 143',
  },
};

module.exports = {
  darkMode: 'class',
  // The Dockerfile's css stage copies only these paths: add a new one to its COPY lines (Project Pitfalls §26).
  content: ['./public/index.html', './public/login.html', './src/web/**/*.ts'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Geist', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'sans-serif'],
        mono: ['"Geist Mono"', 'ui-monospace', 'monospace'],
      },
      colors: {
        ...colors,
        canvas: 'rgb(var(--canvas) / <alpha-value>)',
        card: 'rgb(var(--card) / <alpha-value>)',
        fg: 'rgb(var(--fg) / <alpha-value>)',
        scrim: 'rgb(var(--scrim))',
        brand: { jira: '#1868DB', fresh: '#EA580C' },
      },
    },
  },
  plugins: [
    plugin(({ addBase }) => {
      addBase({
        ':root, html.dark': { ...vars.dark, ...semantic.dark, colorScheme: 'dark' },
        'html.light': { ...vars.light, ...semantic.light, colorScheme: 'light' },
      });
    }),
  ],
};
