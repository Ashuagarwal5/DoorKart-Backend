/**
 * The back-in-stock email. The subject and text are the shop's own message for this event; the layout matches the
 * sign-in email (tables and inline styles only, which most email apps render the same way).
 */
const NAVY = '#0B2147';
const BLUE = '#0A4FC4';
const MUTED = '#5B6475';
const LINE = '#E3E8F0';

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const WHY = 'You get this email because you asked DoorKart to tell you about this product. It is the only one for this request.';

/** The product's page on the shop's website, or null until the website address is saved in Settings. */
export function productLink(websiteUrl: string, slug: string): string | null {
  try {
    const url = new URL(websiteUrl);
    return url.protocol === 'https:' ? `${url.origin}/products/${encodeURIComponent(slug)}` : null;
  } catch {
    return null;
  }
}

export function stockEmail({ title, body, link }: { title: string; body: string; link: string | null }) {
  const text = [title, '', body, ...(link ? ['', `See it here: ${link}`] : []), '', WHY].join('\n');
  const button = link
    ? `<tr><td style="padding:20px 24px 4px 24px;"><a href="${escapeHtml(link)}" style="display:inline-block;background:${BLUE};color:#FFFFFF;border-radius:999px;padding:12px 24px;font-size:15px;font-weight:700;text-decoration:none;">See the product</a></td></tr>`
    : '';
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#F4F6FA;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6FA;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#FFFFFF;border:1px solid ${LINE};border-radius:16px;font-family:Arial,Helvetica,sans-serif;">
<tr><td style="padding:24px 24px 8px 24px;font-size:22px;font-weight:700;color:${BLUE};">DoorKart</td></tr>
<tr><td style="padding:8px 24px 0 24px;font-size:18px;line-height:26px;font-weight:700;color:${NAVY};">${escapeHtml(title)}</td></tr>
<tr><td style="padding:8px 24px 0 24px;font-size:15px;line-height:22px;color:${NAVY};">${escapeHtml(body).replace(/\n/g, '<br>')}</td></tr>
${button}
<tr><td style="padding:20px 24px 24px 24px;"><div style="border-top:1px solid ${LINE};padding-top:16px;font-size:13px;line-height:20px;color:${MUTED};">${WHY}</div></td></tr>
</table>
</td></tr>
</table>
</body></html>`;
  return { subject: title, text, html };
}
