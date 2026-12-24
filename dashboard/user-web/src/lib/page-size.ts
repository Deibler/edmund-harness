/**
 * An iPhone zooms the page in when a field under 16 points is pressed, and
 * leaves it so: words off the side, and the field under the keyboard. Our
 * fields are 16, but whoever reads pages at 85% has them at 13.6. Told that a
 * page has one size, it stays at the reader's own. Two fingers still zoom in
 * Safari, which does not ask the page about that. Android does, so it is told
 * nothing: it leaves the page alone when a field is pressed.
 */
export function holdPageSize(): void {
  if (!CSS.supports("-webkit-touch-callout", "none")) return;
  const page = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (page) page.content += ", minimum-scale=1, maximum-scale=1";
}
