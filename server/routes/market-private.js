// /api/market-private — 게시가 제한된 시장 지표 시계열(회사채·D램 현물)을 Access 로그인한 사람에게만 내보낸다.
// 공개 리포트(/reports)의 "추이 받기" 버튼이 같은 출처로 부른다. 로그인하지 않은 방문자는 Access 가 로그인 화면으로 돌려보내
// 요청이 실패하고, 리포트는 그 절을 그리지 않는다. Access 를 지나도 서버가 JWT 를 다시 검증한다(둘째 방어선).
import fs from 'node:fs';
import { Router } from 'express';
import { getVerifiedEmail } from '../lib/access.js';

export default function marketPrivateRoutes(file) {
  const r = Router();
  r.get('/', async (req, res) => {
    if (!(await getVerifiedEmail(req)))
      return res.status(401).type('text/plain').send('unauthorized');
    if (!fs.existsSync(file))
      return res.status(404).type('text/plain').send('not found');
    // 개인 키로 받은 값이라 공유 캐시에 남기지 않는다.
    res.sendFile(file, {
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': 'application/json',
      },
    });
  });
  return r;
}
