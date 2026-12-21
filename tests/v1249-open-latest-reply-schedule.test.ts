import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// v1.2.49: queue ke aakhri do non-decision item.
// 1. Group open mid-history land hota tha (live reproduce 22 Dec
//    00:45 IST: Channel Contest 18:00 par khula, latest 21:39).
//    ChatArea desktop switch par remount nahi hota, purani chat ka
//    nearBottom=false nayi chat ka auto-scroll rok deta tha, aur
//    smooth scroll agle timeline update se kat jata tha. Ab open/
//    switch par bottom pin (instant), user scroll-up par pin
//    release, search/quote jump par bhi release.
// 2. Reply-after-schedule dead end: schedule arm karke Reply dabane
//    par select disabled + schedule armed rehta tha, Send sirf
//    guard note deta tha. Ab attach/edit ki tarah loud disarm.
const read = (p: string) => readFileSync(p, 'utf8');

describe('v1.2.49 open-at-latest + reply disarms schedule', () => {
  it('chat open/switch pins to latest, scroll-up releases', () => {
    const src = read('src/client/components/ChatArea.tsx');
    expect(src).toContain('pinToBottomRef');
    // room switch resets pin + nearBottom + scroll-down button
    expect(src).toMatch(/useEffect\(\(\) => \{\s*pinToBottomRef\.current = true;\s*nearBottomRef\.current = true;[\s\S]*?\}, \[roomCode\]\);/);
    // instant (not smooth) while pinned, with a next-frame re-pin
    expect(src).toContain("const behavior = pinToBottomRef.current ? 'auto' : 'smooth';");
    expect(src).toContain('requestAnimationFrame');
    // user scroll-up releases; programmatic moves only go down
    expect(src).toContain('el.scrollTop < lastScrollTopRef.current - 4 && distance > 160');
    // search-match and quote jumps release the pin too
    expect(src.match(/pinToBottomRef\.current = false;/g)?.length).toBeGreaterThanOrEqual(3);
    // scroll-to-latest button re-pins
    expect(src).toContain('pinToBottomRef.current = true; nearBottomRef.current = true; setShowScrollDown(false);');
  });

  it('replying disarms an armed schedule loudly, quote kept', () => {
    const src = read('src/client/components/MessageInput.tsx');
    expect(src).toContain('Replies cannot be scheduled yet — schedule off, this reply will send now.');
    expect(src).toMatch(/if \(replyingTo && scheduleMin > 0\) \{/);
    // send-time guard stays as belt-and-braces
    expect(src).toContain('Scheduled messages cannot include a reply yet');
  });

  it('version 1.2.49 synced with update log entry', () => {
    expect(read('src/version.ts')).toContain("'1.2.49'");
    expect(read('package.json')).toContain('"version": "1.2.49"');
    expect(read('public/sw.js')).toContain('voidchat-1.2.49');
    expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.49'");
    expect(read('android/app/build.gradle')).toContain('versionName "1.2.49"');
  });
});
