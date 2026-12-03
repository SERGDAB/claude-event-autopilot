---
expect:
  url: /^https?:\/\/[a-z0-9.-]*localhost/i
---

### Ran Playwright code
```js
await page.goto('{{input.url}}');
```
### Page
- Page URL: {{input.url}}
- Page Title: Nordic Mug Co.
