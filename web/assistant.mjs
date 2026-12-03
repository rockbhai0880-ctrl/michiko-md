/**
 * Msix AI — an offline helper that explains how to drive the panel.
 *
 * Deliberately dependency-free and self-hosted: no API key, no request leaves
 * your server, so nothing here can break when an upstream service changes.
 * Shared by the local panel (web/panel.js) and the hosted panel (site/worker.js).
 */

const TOPICS = [
  {
    id: 'pair',
    test: /(pair|pairing|link.*(number|phone)|connect.*number|get code|pair code)/i,
    reply: (ctx) => [
      'To link your WhatsApp:',
      '',
      '1. Open "Pair Your Number" on this panel.',
      `2. Pick your country — the dial code box fills in automatically.`,
      '3. Type the local number only, no leading zero (example: 9028711461).',
      '4. Tap "Get Pairing Code". A code appears here in a few seconds.',
      '5. On your phone: WhatsApp → Settings → Linked devices → Link with phone number.',
      '6. Enter the code shown on this page.',
      '',
      `Your number must be the owner number (${ctx.owner || 'set BOT_OWNER_NUMBER'}) if you want owner-only commands.`,
      'If the code expires, just tap "Get Pairing Code" again.'
    ].join('\n')
  },
  {
    id: 'qr',
    test: /(qr|scan|no qr|qr code)/i,
    reply: (ctx) => [
      'Using the QR instead of a pairing code:',
      '',
      '1. With the bot waiting, the QR appears inside "Pair Your Number".',
      '2. On your phone: WhatsApp → Settings → Linked devices → Link a device.',
      '3. Scan the square on this page.',
      '',
      'The QR code rotates every ~20 seconds, so the image on screen refreshes itself. If it never appears:',
      `• Tap "New QR" in the session card to force a fresh socket.`,
      '• Check Live Activity for a "connection" error line.',
      `• Confirm the host running the bot can reach WhatsApp (port 443 outbound).`
    ].join('\n')
  },
  {
    id: 'restart',
    test: /(restart|reboot|stuck|reload|crash)/i,
    reply: () => [
      'Restarting the bot:',
      '',
      '• Soft restart: tap "Restart bot" under Your Session. On systemd the service comes back by itself.',
      '• From the server: sudo systemctl restart msix (or your service name).',
      '• Check what happened: journalctl -u msix -n 100 --no-pager',
      '',
      'Restarting never deletes your session — you only re-pair if you tap "Unlink this device".'
    ].join('\n')
  },
  {
    id: 'unlink',
    test: /(unlink|remove.*(device|session)|log ?out|disconnect)/i,
    reply: () => [
      'Removing the linked device:',
      '',
      '1. Go to "Manage My Session" and enter your full number with country code.',
      '2. Tap "Check Status" so the panel confirms which account is live.',
      '3. Tap "Unlink this device" and confirm.',
      '',
      'That logs the bot out of WhatsApp and clears the saved session, so the next start shows a fresh QR. To remove it from your phone as well: WhatsApp → Linked devices → tap the device → Log out.'
    ].join('\n')
  },
  {
    id: 'session',
    test: /(session|status|check|online|linked|connected)/i,
    reply: (ctx) => [
      'Reading the panel:',
      '',
      `• State is "${ctx.status}"${ctx.status === 'open' ? ' — the bot is online.' : ' — link it to go online.'}`,
      '• Total Sessions counts linked devices; Online Now is 1 while the socket is open.',
      `• Uptime is the current process age; memory is live RSS.`,
      '',
      'Use "Manage My Session" to ask the server which number is actually paired, and "Refresh" to pull fresh numbers straight away.'
    ].join('\n')
  },
  {
    id: 'prefix',
    test: /(prefix|command|menu|how.*use.*bot|owner)/i,
    reply: (ctx) => [
      `Prefix: ${ctx.prefix || '.'}`,
      '',
      `Send ${ctx.prefix || '.'}menu in any chat the bot is in to see every command.`,
      `Every command goes in that chat — this panel only handles linking and status, not chats.`,
      '',
      `Owner-only commands are gated on ${ctx.owner || 'BOT_OWNER_NUMBER'}, so another number cannot use them even if it adds the bot to a group.`,
      ctx.prefix === '.' ? `Try ${'.'}ping to confirm the bot is responding.` : ''
    ].filter(Boolean).join('\n')
  },
  {
    id: 'offline',
    test: /(offline|not working|down|error|fail|bug|help|problem|issue)/i,
    reply: () => [
      'Quick diagnosis checklist:',
      '',
      '1. Live Activity at the bottom of the panel — the error line is the fastest clue.',
      '2. If it says "logged out" or 401: your phone removed the device. Pair again.',
      '3. If it says "connection closed": tap "New QR" or restart the service.',
      '4. If the panel itself will not load: check the process and firewall.',
      '   sudo systemctl status msix',
      '   sudo journalctl -u msix -n 80 --no-pager',
      '5. If commands stopped after a restart: confirm .env still has BOT_OWNER_NUMBER and PANEL_PASSWORD.',
      '',
      'Tell me the exact error text and I will narrow it down.'
    ].join('\n')
  }
];

const GREETING = /^(hi|hello|hey|yo|good (morning|afternoon|evening))\b/i;

export function answer(question, context = {}) {
  const text = String(question || '').trim();
  if (!text) {
    return 'Ask me how to pair a number, restart the bot, unlink a device, or find the command prefix.';
  }

  if (GREETING.test(text)) {
    const online = context.status === 'open';
    return [
      `Hey. The bot is currently ${online ? 'online' : 'waiting to be linked'}.`,
      'What do you need — pairing, restarting, or reading the stats?'
    ].join('\n');
  }

  const match = TOPICS.find((topic) => topic.test.test(text));
  if (match) return match.reply(context);

  return [
    'I can help with the panel itself. Try asking about:',
    '',
    '• Pairing a number or getting a pairing code',
    '• The QR code',
    '• Restarting the bot',
    '• Unlinking a device',
    '• Reading the stats / checking a session',
    '• The command prefix and owner controls',
    '',
    'Or tap "Report Bugs" and paste the error you see in Live Activity.'
  ].join('\n');
}

export default { answer };
