import { PlayerApp } from './app.js';

const app = new PlayerApp();

// ?open=<file> (repeatable) opens characters and packages served with the site itself; other origins are not fetched from a link.
for (const value of new URLSearchParams(location.search).getAll('open')) {
  const url = new URL(value, location.href);
  if (url.origin === location.origin) void app.openUrl(url.href);
}
