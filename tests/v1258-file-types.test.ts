import { describe, it, expect } from 'vitest';
import { validateFileType, SUPPORTED_FORMATS_LABEL } from '../src/utils/file-types.ts';
import { validateStoredAttachment } from '../worker/validation.ts';
import { readFileSync } from 'fs';

// Real samples generated with ffmpeg (MP4 H.264, VP9 WEBM, VP8+Opus
// WEBM, MP3/WAV/OGG/M4A, PNG/JPG/WEBP/GIF) and zipfile (ZIP/DOCX/
// XLSX/PPTX) on 2026-12-23; first 512 bytes embedded as base64.
const SAMPLES: Array<[string, string, string, number]> = [
  ['v.mp4', 'video/mp4', 'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAKP9tZGF0AAACrQYF//+p3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NCByMzEwOCAzMWUxOWY5IC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyMyAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTIgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGI=', 12222],
  ['vp9.webm', 'video/webm', 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAsGEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggE4TbuMU6uEHFO7a1Osggrw7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiECPQAAAAAAAFlSua9uuAQAAAAAAAFLXgQFzxYjWEiLU+Spg/5yBACK1nIN1bmSIgQCGhVZfVlA5g4EBI+ODhAvrwgDglLCBQLqBQJqBAlWwiFWxgQBVuYECVe6BAOwBAAAAAAAAAgAAElTDZ0CAc3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2My4xNi4xMDBzc9pjwItjxYjWEiLU+Spg/2fIpUWjh0VOQ09ERVJEh5hMYXZjNjMuMjQuMTAwIGxpYnZweC12cDlnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1SSzngQCjRseBAACAokk=', 2870],
  ['vp8.webm', 'video/webm', 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwEAAAAAADIoEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggGmTbuMU6uEHFO7a1OsgjIR7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiECPgAAAAAAAFlSua0DIrgEAAAAAAABO14EBc8WIDtTHLQoKu92cgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QL68IA4JCwgUC6gUCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAArgEAAAAAAABo14ECc8WIHl4QTu/inoWcgQAitZyDdW5kiIEAhoZBX09QVVNWqoNjLqBWu4QExLQAg4ECI+ODhAExLQDhkZ+BAbWIQOdwAAAAAABiZIEQVe6BAGOik09wdXNIZWFkAQE4AYC7AAAAAAASVMNnQNZzc6BjwIBnyJpFo4dFTkNPREVSRIeNTGF2ZjYzLjE2LjEwMHM=', 12888],
  ['a.mp3', 'audio/mpeg', 'SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYzLjE2LjEwMAAAAAAAAAAAAAAA//tAxAAAAAAAAAAAAAAAAAAAAAAASW5mbwAAAA8AAAAoAAAhXQALCxERGBgYHh4kJCQrKzExMTc3PT09RERKSkpQUFZWVl1dY2NjaWlvb292dnx8fIKCiIiIj4+VlZWbm6Kioqiorq6utLS7u7vBwcfHx83N1NTU2trg4ODm5u3t7fPz+fn5//8AAAAATGF2YzYzLjI0AAAAAAAAAAAAAAAAJAV8AAAAAAAAIV2Kl36nAAAAAAD/+1DEAAAKLEMuVZSAAYEVZiM60AAHqsOOM4XTZPGhwQgcWB9eHxgcRgQeieWzLloPqDsTa/D4YFAUBAMCgkQMTmjRo2wfeIAQBDE4P8EHTnT5zl/Ocv7un3cuD4Pg+HwQDEoAwf0gAQgAAQQAGGo6GHtxCABDFORkaDG0yjW4hQCBxvsHSnZzMDiiZiWExhGEi3uv1sEdAdPgOUSYLV+FqHaMKJb/juGGEuJEev/kiZF4vGJd//LpkXi8iXS7/EQVBURHv+CqAAAABHlvN7pb//tSxASCCHAhLf3RACF/iuFRz9RIWUspMAAFHAAEIGG4O8mrRhmLAXmDgGgEBjAMAgEBTOu/Zc6lWZp1+qhKOHvyrf+tdv9X6v3pxvs=', 8586],
  ['a.wav', 'audio/wav', 'UklGRs5YAQBXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAATElTVBoAAABJTkZPSVNGVA4AAABMYXZmNjMuMTYuMTAwAGRhdGGIWAEAAAAAAf8B/QL4A+4E4AXMBrAHjQhiCS0K7gqkC04M7Ax8Df8NdQ7bDjMPew+0D90P9g//D/gP4Q+6D4MPPA/mDoIODg6NDf0MYQy4CwQLRAp6CacIygfmBvwFCwUVBBoDHgIeAR4AHf8d/iD9Jfwt+zv6T/lp+Iv3tfbp9Sf1cPTF8ybzk/IP8pjxMPHW8IzwUvAn8AzwAfAG8BzwQfB28LvwD/Fy8eTxZPLy8o3zNPTn9Kb1b/ZB9xz4//jq+dr6z/vI/MX9xf7F/8YAxgHEAr8DtwSqBZcGfQdcCDMJAArDCnsLKAzJDF0N4w1bDsUOIA9sD6kP1Q/yD/4P+w/nD8QPkQ9OD/sOmg4qDqsNHw2GDOALLQtwCqkJ1wj9BxsHMgZCBU0EVANXAlgBWABX/1f+Wf1d/GX7cvqE+Z34vffm9hf2U/WZ9OvzSfOz8izysvFG8enwnPBd8C/wEfAC8ATwFfA38GnwqvD78FvxyfFG8tDyaPMN9L70evVA9hD36ffL+LP5ovqX+5D8jP2L/ov/jACMAYsChwN/BHMFYQZJByoIAgnSCZcKUwsCDKYMPA0=', 88278],
  ['a.ogg', 'audio/ogg', 'T2dnUwACAAAAAAAAAADNKM7yAAAAAB0x+0QBHgF2b3JiaXMAAAAAAUSsAAAAAAAAgDgBAAAAAAC4AU9nZ1MAAAAAAAAAAAAAzSjO8gEAAAApZNlxDkD///////////////+BA3ZvcmJpcw0AAABMYXZmNjMuMTYuMTAwAQAAAB8AAABlbmNvZGVyPUxhdmM2My4yNC4xMDAgbGlidm9yYmlzAQV2b3JiaXMiQkNWAQBAAAAkcxgqRqVzFoQQGkJQGeMcQs5r7BlCTBGCHDJMW8slc5AhpKBCiFsogdCQVQAAQAAAh0F4FISKQQghhCU9WJKDJz0IIYSIOXgUhGlBCCGEEEIIIYQQQgghhEU5aJKDJ0EIHYTjMDgMg+U4+ByERTlYEIMnQegghA9CuJqDrDkIIYQkNUhQgwY56ByEwiwoioLEMLgWhAQ1KIyC5DDI1IMLQoiag0k1+BqEZ0F4FoRpQQghhCRBSJCDBkHIGIRGQViSgwY5uBSEy0GoGoQqOQgfhCA0ZBUAkAAAoKIoiqIoChAasgoAyAAAEEBRFMdxHMmRHMmxHAsIDVkFAAABAAgAAKBIiqRIjuRIkiRZkiVZkiVZkuaJqizLsizLsizLMhAasgoASAAAUFEMRXEUBwgNWQUAZAAACKA4iqVYiqVoiueIjgiEhqwCAIAAAAQ=', 5237],
  ['a.m4a', 'audio/mp4', 'AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAAhmcmVlAAAh+G1kYXTeAgBMYXZjNjMuMjQuMTAwAAJMq1qg6QFRnPZ9aUSzm1rSy1xzIkEH4r7D96/A/XvSeHco9jSwEmZcthuOr/V+9++eUso5q8Hhc3ZZuVa1VTOoxqM5lqbSm0orU1pkpkoGBgYGBgYGNmwYGRIgY2bBgYGRIkRs2bBkSJFKbNmzaJEillNm5ZZZZZZZZZUUssssssssssssssssssssssssssssssssssstQFaoBWsIQgVEBWqEIK6q1hDVCtUEIQAKggVQhAcBOo/ezBRirMFGKfXGra/v561HAb/EnL1hjM0sXA88GaVUD5xJ7QxHRKwa6EuDZBJ5xsGARZF3Ud4Qtxb/Y5eJLV0X6Qem9e2PVPVXjYTNelCZiCYIJjgBJPWtbEJovHfp9dLGlJouRZULRCyBC7ad0j6z/p7h/S8Y2jBIHdorHwvmv62zocO7YxnmCulZE8cccZmR68MMJHP8fGZPv76D/HxmT7+8J/j4bT7+8J/j4bT7+5D4+G0+/uR/j4MPf3IU5jBAYSUBEQABEuFRcCF5KgEQsAJgCIEwKCQBChNwAQI1iJYyQfFZ+fB/N61egZpGxFCGADXRQiQCCjkeZjoV9+CiiiiiiihlC6DWjYQ=', 9667],
  ['i.png', 'image/png', 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEklEQVR4nGP8w4AdsOAQH6QSANBkARqrv8JBAAAAAElFTkSuQmCC', 96],
  ['i.jpg', 'image/jpeg', '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAIAAgDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z', 225],
  ['i.webp', 'image/webp', 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoIAAgAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA=', 68],
  ['i.gif', 'image/gif', 'R0lGODlhCAAIAPcfMQAAACQAAEgAAGwAAJAAALQAANgAAPwAAAAkACQkAEgkAGwkAJAkALQkANgkAPwkAABIACRIAEhIAGxIAJBIALRIANhIAPxIAABsACRsAEhsAGxsAJBsALRsANhsAPxsAACQACSQAEiQAGyQAJCQALSQANiQAPyQAAC0ACS0AEi0AGy0AJC0ALS0ANi0APy0AADYACTYAEjYAGzYAJDYALTYANjYAPzYAAD8ACT8AEj8AGz8AJD8ALT8ANj8APz8AAAAVSQAVUgAVWwAVZAAVbQAVdgAVfwAVQAkVSQkVUgkVWwkVZAkVbQkVdgkVfwkVQBIVSRIVUhIVWxIVZBIVbRIVdhIVfxIVQBsVSRsVUhsVWxsVZBsVbRsVdhsVfxsVQCQVSSQVUiQVWyQVZCQVbSQVdiQVfyQVQC0VSS0VUi0VWy0VZC0VbS0Vdi0Vfy0VQDYVSTYVUjYVWzYVZDYVbTYVdjYVfzYVQD8VST8VUj8VWz8VZD8VbT8Vdj8Vfz8VQAAqiQAqkgAqmwAqpAAqrQAqtgAqvwAqgAkqiQkqkgkqmwkqpAkqrQkqtgkqvwkqgBIqiRIqkhIqmxIqpBIqrRIqthIqvxIqgBsqiRsqkhsqmxsqpBsqrRsqthsqvxsqgCQqiSQqkiQqmyQqpCQqrSQqtg=', 842],
  ['f.zip', 'application/zip', 'UEsDBBQAAAAAAAErl12P6ElHBwAAAAcAAAAJAAAAaGVsbG8udHh0bmFtYXN0ZVBLAQIUAxQAAAAAAAErl12P6ElHBwAAAAcAAAAJAAAAAAAAAAAAAACAAQAAAABoZWxsby50eHRQSwUGAAAAAAEAAQA3AAAALgAAAAAA', 123],
  ['d.docx', '', 'UEsDBBQAAAAAAAErl12P6ElHBwAAAAcAAAAJAAAAaGVsbG8udHh0bmFtYXN0ZVBLAQIUAxQAAAAAAAErl12P6ElHBwAAAAcAAAAJAAAAAAAAAAAAAACAAQAAAABoZWxsby50eHRQSwUGAAAAAAEAAQA3AAAALgAAAAAA', 123],
  ['s.xlsx', '', 'UEsDBBQAAAAAAAErl12P6ElHBwAAAAcAAAAJAAAAaGVsbG8udHh0bmFtYXN0ZVBLAQIUAxQAAAAAAAErl12P6ElHBwAAAAcAAAAJAAAAAAAAAAAAAACAAQAAAABoZWxsby50eHRQSwUGAAAAAAEAAQA3AAAALgAAAAAA', 123],
  ['p.pptx', '', 'UEsDBBQAAAAAAAErl12P6ElHBwAAAAcAAAAJAAAAaGVsbG8udHh0bmFtYXN0ZVBLAQIUAxQAAAAAAAErl12P6ElHBwAAAAcAAAAJAAAAAAAAAAAAAACAAQAAAABoZWxsby50eHRQSwUGAAAAAAEAAQA3AAAALgAAAAAA', 123],
  ['n.md', '', 'IyBSZXBvcnQKaGVsbG8=', 14],
  ['d.csv', 'text/csv', 'YSxiCjEsMg==', 7],
  ['d.json', 'application/json', 'eyJhIjoxfQ==', 7],
  ['c.py', '', 'cHJpbnQoMSk=', 8],
  ['t.txt', 'text/plain', 'aGVsbG8=', 5],
  ['x.pdf', 'application/pdf', 'JVBERi0xLjQgZmFrZQ==', 13],
];

describe('v1.2.58 file-type validation (Top-50 P0)', () => {
  it('accepts every real sample incl. MP4, VP8/VP9 WEBM, MD, work files', () => {
    for (const [name, mime, b64] of SAMPLES) {
      const head = new Uint8Array(Buffer.from(b64, 'base64'));
      const v = validateFileType(name, mime, head);
      expect(v.ok, `${name}: ${v.ok ? '' : v.error}`).toBe(true);
    }
  });

  it('server stored-attachment gate accepts MP4/WEBM/MD/DOCX/ZIP data URLs', () => {
    for (const name of ['v.mp4', 'vp9.webm', 'vp8.webm', 'n.md', 'd.docx', 'f.zip']) {
      const [, , b64, size] = SAMPLES.find(([n]) => n === name)!;
      const head = Buffer.from(b64, 'base64');
      const mime = validateFileType(name, '', new Uint8Array(head));
      expect(mime.ok).toBe(true);
      if (!mime.ok) continue;
      const r = validateStoredAttachment({
        dataUrl: `data:${mime.mime};base64,${head.toString('base64')}`,
        type: mime.mime, size: head.length, name,
      });
      expect(r.ok, name).toBe(true);
      expect(size).toBeGreaterThan(0);
    }
  });

  it('error names the real reason: unsupported ext, MIME mismatch, fake signature', () => {
    const exe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00]);
    expect(validateFileType('setup.exe', '', exe)).toMatchObject({ ok: false });
    const [, , mp4] = SAMPLES[0];
    const head = new Uint8Array(Buffer.from(mp4, 'base64'));
    const mismatch = validateFileType('v.mp4', 'image/png', head);
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error).toContain('mismatch');
    const fake = validateFileType('movie.mp4', 'video/mp4', exe);
    expect(fake.ok).toBe(false);
    if (!fake.ok) expect(fake.error).toContain('signature');
    expect(SUPPORTED_FORMATS_LABEL).toContain('video up to 50 MB');
  });

  it('client shows limit before upload and plays video/audio in chat', () => {
    const input = readFileSync('src/client/components/MessageInput.tsx', 'utf8');
    expect(input).toContain('maximum 3 MB in encrypted rooms');
    expect(input).toContain('video up to 50 MB, other files up to 25 MB');
    expect(input).toContain('.mp4');
    expect(input).toContain('.md');
    expect(input).not.toContain('Unsupported file type. Allowed formats: JPG');
    // v1.2.69: previews moved to AttachmentPreview (same players).
    const chat = readFileSync('src/client/components/AttachmentPreview.tsx', 'utf8');
    expect(chat).toContain('<video controls');
    expect(chat).toContain('<audio controls');
  });
});
