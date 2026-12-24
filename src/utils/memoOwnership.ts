/**
 * 备忘的学生归属判定。
 *
 * 备忘数据是全学生共享的一份列表(memos.json),每条备忘靠 studentId 字段
 * 标明属于哪个学生;没有该字段的旧数据(功能上线前记录的)在所有学生页
 * 都可见,直到某个学生页打开备忘页把它认领(写入自己的 studentId)。
 */
export interface MemoOwner {
  studentId?: unknown;
}

export const belongsToStudent = (memo: MemoOwner, studentId: string): boolean =>
  memo.studentId === undefined || memo.studentId === studentId;