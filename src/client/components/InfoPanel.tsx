import React, { useEffect } from 'react';
import { ArrowLeft, Sparkles, CircleHelp, ShieldCheck, History, BookOpen, ChevronRight } from 'lucide-react';
import { APP_VERSION } from '../../version.ts';
import { useFocusTrap } from '../../hooks/useFocusTrap.ts';

/**
 * Help & About: Features / FAQ / Privacy Policy / Update Log / Guide.
 * Content rule (Abhishek, 2026-12-17): only what is actually live is
 * listed as a feature; limitations are stated plainly in FAQ/Privacy.
 * No zero-knowledge claim for cloud chats — see the Privacy section.
 * Update Log: add a dated entry at the top on every version bump.
 */
export type InfoSection = 'menu' | 'features' | 'faq' | 'privacy' | 'updates' | 'guide';

const TITLES: Record<InfoSection, string> = {
  menu: 'Help & About',
  features: 'Features',
  faq: 'FAQ',
  privacy: 'Privacy Policy',
  updates: 'Update Log',
  guide: 'Guide',
};

const FEATURES: { title: string; items: string[] }[] = [
  {
    title: 'Chats that wait for no one',
    items: [
      'Personal, group, channel and Saved Messages work like a cloud chat: message bhej do, dusra banda offline ho to bhi message server par store hokar uske aane par mil jata hai.',
      'File, photo aur voice note bhi cloud storage se jate hain — offline bande ko bhi, Saved Messages me bhi, aur history se wapas bhi aate hain.',
      'Purani history "Load older" se page-by-page khulti hai; search loaded messages me hota hai (chat me saaf likha hai).',
    ],
  },
  {
    title: 'Groups, your rules',
    items: [
      'Private invite-only groups: sirf invite link wala join karega, bahar wala history nahi padh sakta. Public group bhi bana sakte ho.',
      'Invite link reset: admin purana link band karke naya bana sakta hai — nikala gaya banda purane link se wapas nahi ghusega.',
      'Polls group me: vote, result, expiry — vote fail ho to error dikhta hai, chup-chaap gayab nahi hota.',
      'Scheduled messages: time set karke message queue me rakho.',
    ],
  },
  {
    title: 'Account security',
    items: [
      'Password change (dusri sessions apne aap band), 2FA with recovery codes (10 codes, ek baar dikhte hain, har code sirf ek baar chalta hai).',
      '"Terminate all other sessions": khoya phone ho to baaki sab login band.',
      'Safety number: chat ke info panel me dono taraf ka number mila kar verify karo; key badle to banner warning deta hai.',
      'Login protection: galat password baar-baar dalne par account kuch der lock ho jata hai.',
    ],
  },
  {
    title: 'Phone par aasan',
    items: [
      'Message ya chat ko dabaye rakho (long-press) — pin, archive, mute jaise options khul jate hain. Keyboard se bhi message actions milte hain.',
      'Browser/app Back button sahi chalta hai: pehle khula panel/modal band, phir chat se list par wapas.',
      'Light aur dark theme dono, emoji status profile ke sath sync hota hai.',
    ],
  },
];

const FAQ: { q: string; a: string }[] = [
  { q: 'Dusra banda offline hai, message jayega?', a: 'Haan. Personal/group/Saved chat me message server par store ho jata hai aur dusra banda jab aayega, use mil jayega. File/photo/voice bhi aise hi jate hain.' },
  { q: 'File kitni badi bhej sakta hoon?', a: 'Ek attachment ki limit 3 MB hai.' },
  { q: 'Private aur public group me fark?', a: 'Private group me sirf invite link wala join kar sakta hai aur history sirf members padh sakte hain. Public group discovery me dikhta hai aur koi bhi join kar sakta hai. Naya group default public banta hai — private chahiye to banate time chun lo.' },
  { q: 'Invite link kisi galat bande ke paas chala gaya?', a: 'Admin group info se "Reset link" dabaye — purana link turant mar jayega, naya link sirf jinhe doge wahi join kar payenge.' },
  { q: 'Password bhool gaya?', a: 'Abhi email-based password reset nahi hai. Login hai to Settings se password badal sakte ho. 2FA on hai to recovery code se login ho sakta hai — codes sambhal kar rakho, har code sirf ek baar chalta hai.' },
  { q: 'Scheduled message time par jayega?', a: 'Scheduled message tab bhejta hai jab chat khuli ho — app band ho to message agle khulne par jayega.' },
  { q: 'Safety number kya hai?', a: 'Har encrypted chat ka ek number hota hai. Dono bande apne phone par number mila lein to pakka ho jata hai ki beech me koi aur nahi hai. Key badle to app warning banner dikhata hai.' },
  { q: 'Search purana message kyu nahi dhoondh raha?', a: 'Search abhi loaded messages me hota hai. "Load older" dabakar purani history lao, phir search karo.' },
];

const PRIVACY: string[] = [
  'Cloud chats (personal, group, channel, Saved Messages): text aur cloud file/photo/voice server par store hote hain, taaki offline bande ko bhi message mile — Telegram jaisa model. Iska matlab: ye chats zero-knowledge nahi hain; server chalane wala stored data dekh sakta hai. History sirf chat ke members ko milti hai, bina login kuch nahi milta.',
  'Encrypted route: ad-hoc code rooms aur online encrypted exchange me ECDH + AES-256-GCM encryption browser me hota hai; safety number se verify kar sakte ho. Key badalne par warning aati hai.',
  'Password: server par password kabhi plain nahi rakha jata — salted PBKDF2 hash rakha jata hai. Session tokens bhi hash karke rakhe jate hain; web par session HttpOnly cookie me rehta hai.',
  '2FA recovery codes: sirf unke hash rakhe jate hain; asli code sirf tumhare paas hota hai, ek baar dikhta hai.',
  'Kya store hota hai: account (username, profile), group/channel membership, cloud chat history aur attachments, sessions. Ad-hoc code room expire hone par uska chatlog delete ho jata hai.',
  'Ads/tracking: VoidChat me ads nahi hain aur data becha nahi jata.',
];

const UPDATES: { version: string; date: string; notes: string[] }[] = [
  {
    version: '1.1.8',
    date: '17 December 2026',
    notes: [
      'New account privacy fix: nayi ID par ab kisi aur ke public groups/channels home list me nahi dikhenge — sirf aapki khud ki chats aur Saved Messages dikhengi; public groups/channels sirf Search karne par Discover me aayenge',
      'Naya group banate waqt Private mode by default ON rahega',
    ],
  },
  {
    version: '1.1.7',
    date: '17 December 2026',
    notes: [
      'Attachment download fail ho to naam/size ke sath Retry card — khali bubble nahi',
      'Call chalte hue chat chhodne par confirm box, focus call dialog ke andar hi rahega',
      'Avatar aur sender naam ke rang light/dark dono me saaf padhne layak',
      'Delete hue message ka attachment ab load nahi hoga',
    ],
  },
  {
    version: '1.1.6',
    date: '17 December 2026',
    notes: [
      'Ban aur Reset invite link ab app ke andar confirm box se — browser wala purana popup gaya',
      'Call chalte hue chat chhodne par bhi wahi confirm box, galti se call nahi kategi',
      'Attachment load na ho to naam/size ke sath Retry button dikhega — khali bubble nahi',
      'Light mode me text contrast aur saaf, padhne me aasan',
    ],
  },
  {
    version: '1.1.5',
    date: '17 December 2026',
    notes: [
      'Delete for everyone ab sach me sabke liye delete: personal/group/channel/Saved me deleted message reload par wapas nahi aayega, offline member ko bhi nahi dikhega, attachment bhi server se saaf',
      'Edit bhi server par save: edited text reload aur dusre member ke paas bhi wahi dikhega, (edited) nishan ke sath',
      'Sirf message bhejne wala hi use delete/edit kar sakta hai — dusra member nahi',
      'Keyboard focus trap ab drawer, story, profile, forward aur voice-call screen par bhi — Tab modal ke andar hi ghumega',
    ],
  },
  {
    version: '1.1.4',
    date: '17 December 2026',
    notes: [
      'Keyboard focus ab modal ke andar rehta hai (Settings, Group info, Help, confirm, view-once) — Tab dabane par peeche wali chat me nahi jata, band karne par focus wapas wahi jahan se khula tha',
      'Stories halki: list me sirf naam/text aata hai, photo story kholne par hi load hoti hai — chat list tez khulegi',
      'Server safai: purane expired login sessions, lock counters aur duplicate-create records apne aap saaf hote hain',
    ],
  },
  {
    version: '1.1.3',
    date: '17 December 2026',
    notes: [
      'Security: dusra member aapki participant ID use karke aapko room se kick ya aapke naam se join nahi kar sakta',
      'Private chat adoption par purani planted history aur anonymous live connection saaf — personal/Saved chat me bahar wala nahi ghusega',
      'Attachment server par bhi check: sirf allowed file types, max 3 MB — galat type/size wali file reject',
      'Failed stored message ka Retry ab sach me dobara bhejta hai (personal/group/channel/Saved)',
      'Group topics max 50, poll me wahi option dobara dabane par duplicate update nahi, typing flood band',
      '1 member / 1 subscriber — plural copy fix',
    ],
  },
  {
    version: '1.1.2',
    date: '17 December 2026',
    notes: [
      'Chat list ab sirf aapki joined chats dikhati hai — public groups/channels alag Discover section me, naye account me dusro ki chats nahi',
      'Dusre ka message left, apna right — account badalne par bhi sahi side',
      'Username search: exact username sabse upar, tap karte hi personal chat; blocked user se chat nahi khulti',
      'Chat bar saaf: attach, message, emoji, mic/send — schedule aur silent ab clock icon ke andar',
      'Stored group/personal chat me encryption-verify banner nahi aayega',
      'Ek hi naam case badal kar dusra account ya dusra group member nahi ban sakta',
    ],
  },
  {
    version: '1.1.1',
    date: '17 December 2026',
    notes: [
      'Group ban-list: admin kisi ko ban kare to wo wapas join nahi kar sakta — invite link se bhi nahi; unban admin hi karega',
      'Invite link aur member add ab sirf admin ke paas — plain member ko invite code milta hi nahi',
      'Remove/ban par live connection turant band — online banda bhi group se bahar',
      'Public group ko private karne par purana invite link khud reset ho jata hai',
      'Password minimum 10 se 6 character',
      'Voice call: Back dabane par call minimize hokar chat par wapas, call chalti rehti hai (bar tap = full screen)',
    ],
  },
  {
    version: '1.1.0',
    date: '17 December 2026',
    notes: [
      'Light mode fix: drawer, chat list, settings aur modals me white-on-white text khatam — dono theme saaf padhne layak',
      'Help & About: Features, FAQ, Privacy Policy, Update Log aur Guide pages (ye wale)',
      'Cloud storage: file/photo/voice offline bande ko bhi, Saved Messages me bhi; history se wapas aata hai',
      'Private invite-only groups + invite link reset',
      'Password change, 2FA recovery codes, terminate other sessions',
      'Safety number verification + key-change warning',
      'Browser Back navigation + modal back-close',
      'Mobile long-press menus, keyboard message actions',
      'History pagination (Load older), honest search note',
      'Scheduled-message, poll-vote aur storage hardening',
      'Login backoff (baar-baar galat password par lock), member-list privacy',
      'Version ab har update ke sath badlega — drawer me hamesha sahi version',
    ],
  },
  {
    version: '1.0.5',
    date: '16 December 2026',
    notes: [
      'Security audit ke saare critical/high fix: har API par login, membership checks, sender/owner token se, session expiry, HttpOnly cookie',
      'Telegram-style cloud model: offline bande ko bhi message milta hai',
      'Security headers, rate limiting, Android hardening',
    ],
  },
];

const GUIDE: string[] = [
  'Account banao: username + kam se kam 6 character ka password. 2FA on karo to recovery codes likh kar surakshit rakho.',
  'Chat shuru karo: user list se banda chuno ya Saved Messages me apne liye note/file rakho. Dusra offline ho tab bhi message chala jayega.',
  'Group banao: naam do, private ya public chuno. Private group ka invite link sirf jinhe chahiye unhi ko do; link leak ho to Reset link.',
  'Message options: message ko dabaye rakho (phone) ya keyboard se actions kholo — reply, pin, react, forward.',
  'Poll banao: group me poll dalo, sab vote karenge, result wahi dikhega.',
  'Scheduled message: bhejne se pehle time set karo; chat khuli rehne par time par chala jayega.',
  'Safety verify karo: chat info me safety number dusre bande se milao, phir verified mark karo.',
  'Settings: password badlo, 2FA/recovery codes sambhalo, dusri sessions band karo, emoji status lagao.',
  'Back button: pehle panel/modal band hoga, phir chat se list — galti se app se bahar nahi jaoge.',
];

export const InfoPanel: React.FC<{
  section: InfoSection;
  onSection: (s: InfoSection) => void;
  onClose: () => void;
}> = ({ section, onSection, onClose }) => {
  const trapRef = useFocusTrap<HTMLDivElement>();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const menuRow = (icon: React.ReactNode, label: string, sub: string, target: InfoSection) => (
    <button type="button" onClick={() => onSection(target)}
      className="w-full flex items-center gap-3.5 px-5 py-3 hover:bg-[#202B36] text-left cursor-pointer transition-colors">
      <span className="text-[#8B9BAB] shrink-0">{icon}</span>
      <span className="flex-1 min-w-0">
        <span className="block text-[15px] truncate">{label}</span>
        <span className="block text-xs text-[#8B9BAB] truncate">{sub}</span>
      </span>
      <ChevronRight className="w-4 h-4 text-[#5D7285] shrink-0" />
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
      <div ref={trapRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={TITLES[section]}
        className="bg-[#17212B] text-white rounded-2xl w-full max-w-[480px] max-h-[88dvh] flex flex-col overflow-hidden shadow-2xl border border-black/40"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 py-3.5 border-b border-black/30 shrink-0">
          {section !== 'menu' && (
            <button type="button" aria-label="Back" onClick={() => onSection('menu')}
              className="w-8 h-8 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer">
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
          <h2 className="font-semibold text-[17px] flex-1">{TITLES[section]}</h2>
          <button type="button" onClick={onClose} aria-label="Close"
            className="w-8 h-8 rounded-full flex items-center justify-center text-[#8B9BAB] hover:bg-[#202B36] hover:text-white cursor-pointer">✕</button>
        </div>

        <div className="flex-1 overflow-auto select-text break-words">
          {section === 'menu' && (
            <div className="pb-4">
              <p className="px-5 pt-4 pb-2 text-sm text-[#8B9BAB]">VoidChat Version {APP_VERSION}</p>
              {menuRow(<Sparkles className="w-[22px] h-[22px]" />, 'Features', 'Kya-kya milta hai', 'features')}
              {menuRow(<CircleHelp className="w-[22px] h-[22px]" />, 'FAQ', 'Aam sawal-jawab', 'faq')}
              {menuRow(<ShieldCheck className="w-[22px] h-[22px]" />, 'Privacy Policy', 'Data kahan, kaise store hota hai', 'privacy')}
              {menuRow(<History className="w-[22px] h-[22px]" />, 'Update Log', `Version ${APP_VERSION} me kya naya hai`, 'updates')}
              {menuRow(<BookOpen className="w-[22px] h-[22px]" />, 'Guide', 'Naye user ke liye step-by-step', 'guide')}
            </div>
          )}

          {section === 'features' && (
            <div className="px-5 py-4 space-y-5">
              {FEATURES.map((g) => (
                <section key={g.title}>
                  <h3 className="font-semibold text-[15px] text-[#6AB3F3] mb-1.5">{g.title}</h3>
                  <ul className="list-disc pl-5 space-y-1.5 text-sm leading-5">
                    {g.items.map((it) => <li key={it}>{it}</li>)}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {section === 'faq' && (
            <div className="px-5 py-4 space-y-2">
              {FAQ.map((f) => (
                <details key={f.q} className="rounded-xl bg-[#242F3D] px-4 py-3">
                  <summary className="text-sm font-medium cursor-pointer">{f.q}</summary>
                  <p className="mt-2 text-sm leading-5 text-[#8B9BAB]">{f.a}</p>
                </details>
              ))}
            </div>
          )}

          {section === 'privacy' && (
            <div className="px-5 py-4 space-y-3">
              {PRIVACY.map((p) => <p key={p} className="text-sm leading-6">{p}</p>)}
            </div>
          )}

          {section === 'updates' && (
            <div className="px-5 py-4 space-y-5">
              {UPDATES.map((u) => (
                <section key={u.version}>
                  <h3 className="font-semibold text-[15px]">
                    Version {u.version} <span className="text-xs font-normal text-[#8B9BAB]">— {u.date}</span>
                  </h3>
                  <ul className="list-disc pl-5 mt-1.5 space-y-1.5 text-sm leading-5">
                    {u.notes.map((n) => <li key={n}>{n}</li>)}
                  </ul>
                </section>
              ))}
            </div>
          )}

          {section === 'guide' && (
            <ol className="px-5 py-4 list-decimal pl-10 space-y-2.5 text-sm leading-6">
              {GUIDE.map((g) => <li key={g}>{g}</li>)}
            </ol>
          )}
        </div>
      </div>
    </div>
  );
};
