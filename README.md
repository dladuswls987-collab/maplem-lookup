# 메이플M 조회 사이트

넥슨 Open API(메이플스토리M)로 캐릭터 정보와 랭킹을 조회하는 사이트입니다.

## 기능
- **캐릭터 조회**: 월드 + 캐릭터명 → 기본 정보, 능력치, 장착 장비, 길드, 유니온
- **랭킹**: 전투력 / 레벨 / 유니온 / 무릉도장 / 시간의 근원 / 커닝 M 타워 / 업적 (월드·날짜 선택)
- 같은 요청은 서버에서 5분간 캐시 (호출 한도 절약)
- API 키는 서버에만 있고 브라우저에 노출되지 않음

## 실행 방법
1. [NEXON Open API](https://openapi.nexon.com)에 로그인 → 애플리케이션 등록 → 게임에서 **메이플스토리M** 선택 → API 키 복사
2. `.env.example`을 `.env`로 복사하고 키 붙여넣기
3. Node.js 18 이상 설치 후 실행:
   ```
   npm start
   ```
4. 브라우저에서 http://localhost:3000 접속

추가 패키지 설치(`npm install`)는 필요 없습니다.

## 구조
```
server.js        프록시 서버 (넥슨 API 호출, 캐시, 오류 메시지 한글화)
public/index.html 화면
.env             API 키 (git에 올리지 마세요)
```

## 서버 API
| 경로 | 파라미터 |
|---|---|
| `/api/character` | `world`, `name` |
| `/api/ranking` | `type`, `date`(YYYY-MM-DD), `world`(선택), `page`(선택) |
| `/api/notice` | 없음 |

## 배포
Render, Railway, Fly.io 같은 Node 호스팅에 올리고 환경변수 `NEXON_API_KEY`만 설정하면 됩니다.
개발용 키는 호출 한도가 낮으니 공개 서비스로 운영하려면 넥슨 Open API 콘솔에서 서비스 단계 키를 신청하세요.

## 주의
- 넥슨 약관상 화면에 **"Data based on NEXON Open API"** 문구를 표시해야 합니다 (하단에 포함됨).
- 랭킹은 전날 데이터까지 조회됩니다.
