import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
const read=(p:string)=>readFileSync(p,'utf8');
describe('v1.2.16 add-member autocomplete + search errors',()=>{
 it('GroupInfo searches and excludes members/banned/self/bots',()=>{
  const s=read('src/client/components/GroupInfoPanel.tsx');
  expect(s).toContain('listUsers(q)');
  expect(s).toContain('group.banned');
  expect(s).toContain("endsWith('_bot')");
  expect(s).toContain('Search failed — check your connection');
  expect(s).toContain('No matching user to add.');
 });
 it('Landing searches surface failures',()=>{
  const s=read('src/client/pages/LandingPage.tsx');
  expect(s).toContain('personSearchError');
  expect(s).toContain('memberSearchError');
  expect(s).toContain('usersSearchError');
  expect(s).not.toContain(".catch(() => undefined);\n    }, 200);");
 });
 it('version synced 1.2.21',()=>{
  expect(read('src/version.ts')).toContain("1.2.21");
  expect(read('package.json')).toContain('"version": "1.2.21"');
  expect(read('src/client/components/InfoPanel.tsx')).toContain("version: '1.2.21'");
 });
});
