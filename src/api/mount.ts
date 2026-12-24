/**
 * 统一网关挂载前缀。
 *
 * fnOS 统一网关入口下,页面跑在 /app/class-schedule/ 这类前缀里:网关只转发该前缀下的
 * 请求,站内绝对路径(/api/*、图片)必须带前缀才能到达服务。服务端发 index.html 时把
 * 当前前缀注入 window.__TRIM_MOUNT__。直连端口 / Docker 模式没有前缀,为空串,
 * 下面所有函数原样返回,行为与改造前一致。
 */
const readMount = (): string => {
  if (typeof window === 'undefined') return '';
  const raw = (window as unknown as { __TRIM_MOUNT__?: unknown }).__TRIM_MOUNT__;
  if (typeof raw !== 'string' || !raw.startsWith('/')) return '';
  return raw.replace(/\/+$/, '');
};

export const MOUNT = readMount();

/** 站内绝对路径补挂载前缀;dataURL、外链、相对路径原样返回 */
export const withMount = (path: string): string =>
  path.startsWith('/') ? MOUNT + path : path;

/** 带前缀的 pathname 剥回站内路径,供路由正则匹配;不带前缀时原样返回 */
export const stripMount = (path: string): string =>
  MOUNT && path.startsWith(MOUNT) ? path.slice(MOUNT.length) || '/' : path;