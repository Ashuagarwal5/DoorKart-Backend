/**
 * The sign-in and registration code email.
 *
 * - The subject never contains the code: it would show on a locked phone's notifications.
 * - The code sits alone in its own block, as plain digits with no spaces in the text (the spacing is only visual),
 *   so a long-press or double-click selects exactly the code and a paste gives the six digits.
 * - Email clients do not run scripts, so there is no copy button: the customer copies the code and uses
 *   "Paste code" in the app.
 * - Tables and inline styles only, the layout most email apps render the same way.
 */
export type OtpEmailInput = { action: 'sign-in' | 'registration'; code: string; expiryMinutes: number };

const NAVY = '#0B2147';
const BLUE = '#0A4FC4';
const MUTED = '#5B6475';
const LINE = '#E3E8F0';

export function otpEmail({ action, code, expiryMinutes }: OtpEmailInput) {
  if (!/^\d{6}$/.test(code)) throw new Error('A sign-in code must be exactly six digits');
  const subject = `Your DoorKart ${action} code`;
  const text = [
    `Your DoorKart ${action} code:`,
    '',
    code,
    '',
    `It works for ${expiryMinutes} minutes and only once.`,
    'Copy it, then tap "Paste code" in the DoorKart app.',
    '',
    'Never share this code with anyone. DoorKart staff will never ask for it.',
    'If you did not ask for it, you can ignore this email.',
  ].join('\n');
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${subject}</title></head>
<body style="margin:0;padding:0;background:#F4F6FA;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6FA;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#FFFFFF;border:1px solid ${LINE};border-radius:16px;font-family:Arial,Helvetica,sans-serif;">
<tr><td style="padding:24px 24px 8px 24px;font-size:22px;font-weight:700;color:${BLUE};">DoorKart</td></tr>
<tr><td style="padding:8px 24px 0 24px;font-size:16px;line-height:24px;color:${NAVY};">Your ${action} code is:</td></tr>
<tr><td style="padding:16px 24px;">
<div style="background:#EEF3FC;border-radius:12px;padding:16px;text-align:center;font-family:'Courier New',Courier,monospace;font-size:34px;font-weight:700;letter-spacing:8px;color:${NAVY};-webkit-user-select:all;user-select:all;">${code}</div>
</td></tr>
<tr><td style="padding:0 24px;font-size:15px;line-height:22px;color:${NAVY};">It works for <strong>${expiryMinutes} minutes</strong> and only once. Copy it, then tap <strong>Paste code</strong> in the DoorKart app.</td></tr>
<tr><td style="padding:16px 24px 24px 24px;font-size:13px;line-height:20px;color:${MUTED};border-top:1px solid ${LINE};">Never share this code with anyone. DoorKart staff will never ask for it. If you did not ask for it, you can ignore this email.</td></tr>
</table>
</td></tr>
</table>
</body></html>`;
  return { subject, text, html };
}
