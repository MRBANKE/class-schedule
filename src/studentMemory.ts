/**
 * 按设备"常驻"的学生 ID。
 *
 * 入口页原本只认 URL 里的 ?id=,每次点桌面图标都要重输。成功看过某个学生一次
 * 之后在本机记住它,下次打开不带 ?id= 的根路径(桌面图标、手敲地址)直接进该学生页。
 * 只存本机(localStorage),不上报服务器:家里每台设备可以各自常驻自己看的孩子。
 * 存储不可用(无痕等)时各函数退化为"没有记忆",行为与改造前一致。
 */
const KEY = 'class-schedule:lastStudentId';

export const getLastStudentId = (): string => {
  try {
    return window.localStorage.getItem(KEY) || '';
  } catch {
    return '';
  }
};

export const rememberStudentId = (id: string): void => {
  try {
    window.localStorage.setItem(KEY, id);
  } catch {
    /* 存储不可用时忽略 */
  }
};

export const clearLastStudentId = (): void => {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    /* 存储不可用时忽略 */
  }
};