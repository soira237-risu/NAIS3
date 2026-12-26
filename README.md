<div align="center">

# NAIS3 Web

<img src="build/icon-win.png" width="128" alt="NAIS3" />

**NAIS3를 Docker 서버로 돌리고, PC·태블릿·폰 브라우저에서 쓰는 포크**

[![Docker](https://github.com/soira237-risu/NAIS3/actions/workflows/docker.yml/badge.svg?branch=web)](https://github.com/soira237-risu/NAIS3/actions/workflows/docker.yml)
[![Image](https://img.shields.io/badge/ghcr.io-nais3-2496ED?logo=docker&logoColor=white)](https://github.com/soira237-risu/NAIS3/pkgs/container/nais3)
[![License](https://img.shields.io/badge/License-GPL--3.0-blue)](LICENSE)

한국어 · [English](README.en.md)

</div>

---

[NAIS3](https://github.com/sunanakgo/NAIS3)는 NovelAI 이미지 생성용 데스크톱 앱입니다. 이 저장소는 그 앱을 NAS 같은 서버의 Docker 컨테이너에서 실행하도록 바꾼 비공식 포크입니다. 생성과 저장은 서버가 맡으므로 브라우저를 닫아도 대기열은 계속 돌고, 어느 기기로 접속하든 같은 작업 공간이 열립니다.

> [!WARNING]
> **앱에 로그인 기능이 없습니다.** 접속할 수 있는 사람은 누구나 등록된 NovelAI 계정으로 이미지를 생성할 수 있습니다. 포트를 공유기나 인터넷에 열지 말고 [Tailscale](https://tailscale.com/) 같은 사설망 안에서만 쓰세요.

데스크톱 앱(Windows·macOS)이 필요하면 [원본 저장소의 Releases](https://github.com/sunanakgo/NAIS3/releases)에서 받으세요. 이 포크는 데스크톱 설치 파일을 배포하지 않습니다.

## 원본과 다른 점

- **Docker 서버** — 앱의 메인 프로세스를 Electron 없이 Node.js에서 실행합니다. 이미지는 GitHub Actions가 빌드하고 시험한 뒤 GHCR에 올립니다.
- **폰·태블릿 화면** — 폰은 하단 탭, 태블릿은 2단 배치입니다. 핀치 확대, 터치 순서 바꾸기, 뒤로가기를 지원하고, 홈 화면에 앱처럼 설치할 수 있습니다(PWA).
- **브라우저로 파일 주고받기** — 서버의 파일 대화상자 대신 업로드와 다운로드를 씁니다. 이미지 저장과 `.nais` 백업 가져오기·내보내기도 브라우저에서 합니다.
- **대기열 보존** — 끝나지 않은 대기열을 저장합니다. 서버를 다시 시작하면 보류 상태로 돌아오고, 이어서 생성할지 직접 고릅니다.
- **실패할 때 Anlas 보호** — 이미 과금됐을 수 있는 요청은 자동으로 다시 보내지 않습니다. 계정·잔액 오류나 연속 실패가 나면 대기열을 멈춥니다.
- **전송량 절감** — 응답을 압축하고 썸네일과 원본 이미지를 브라우저 캐시에서 재사용합니다.

생성, i2i, 인페인트, 캐릭터 프롬프트, 조각, 바이브 트랜스퍼, 씬 모드, 디렉터 툴 같은 기능은 원본과 같습니다. 자세한 소개는 [원본 README](https://github.com/sunanakgo/NAIS3#readme)를 참고하세요.

### 웹에서 안 되는 것

- 내장 웹 브라우저, 탐색기에서 폴더 열기, 앱 안에서의 자동 업데이트
- 앱 설정에서 저장 폴더 바꾸기 (Docker 볼륨으로 정합니다)
- 폰 화면에서 인페인트 마스크 편집과 디렉터 툴 쓰기 (태블릿이나 PC에서 열어 주세요)

## 바로 실행해 보기

Docker가 있는 x86-64(amd64) PC나 서버면 됩니다. ARM용 이미지는 없습니다.

```sh
docker run -d --name nais3 \
  -p 127.0.0.1:8585:8080 \
  -v nais3-data:/data \
  ghcr.io/soira237-risu/nais3:latest
```

같은 컴퓨터에서 <http://127.0.0.1:8585>를 열고 NovelAI 토큰을 등록하세요. 이 방법은 토큰을 암호화하지 않고 저장하므로, 계속 쓸 서버라면 아래 방법으로 설치하세요.

## NAS·서버에 설치

Docker Compose v2가 필요합니다. 아래는 Synology 경로를 예로 든 것입니다.

**1. 파일 받기**

```sh
mkdir -p /volume1/docker/nais3 && cd /volume1/docker/nais3
base=https://raw.githubusercontent.com/soira237-risu/NAIS3/web/deploy
curl -fsSLO $base/docker-compose.yml
curl -fsSLO $base/nas-deploy.sh
curl -fsSL $base/.env.example -o .env
chmod 600 .env && chmod +x nas-deploy.sh
```

**2. `.env` 채우기**

| 변수 | 내용 |
|---|---|
| `NAIS3_DATA_DIR` | DB, 백업, 라이브러리를 둘 폴더. SMB·NFS가 아닌 로컬 볼륨이어야 합니다 |
| `NAIS3_PICTURES_DIR` | 생성한 이미지를 둘 폴더 |
| `PUID` / `PGID` | 두 폴더의 소유자. `id <사용자>`로 확인합니다 |
| `NAIS_SECRET_KEY` | NovelAI 토큰을 암호화하는 키. `openssl rand -base64 32`로 만들어 따로 보관하세요. 잃어버리면 토큰을 다시 등록해야 합니다 |
| `NAIS_ALLOWED_HOSTS` | 접속을 허용할 호스트 이름. 예: `nas.example.ts.net` |
| `NAIS3_MEM_LIMIT` | 컨테이너 메모리 상한. 기본 `768m` |

나머지 변수는 [`.env.example`](deploy/.env.example)의 주석에 설명되어 있습니다.

**3. 실행**

```sh
sudo ./nas-deploy.sh
```

폴더를 준비하고 이미지를 받아 컨테이너를 띄운 뒤, 정상 상태가 될 때까지 확인합니다.

**4. 다른 기기에서 접속**

포트는 서버 자신(`127.0.0.1`)에게만 열립니다. Tailscale을 쓴다면 서버에서 다음을 실행하세요.

```sh
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8585
```

이제 같은 tailnet의 기기에서 `https://<서버의 tailnet 이름>:8443/`으로 접속합니다. 이미지 클립보드 복사, 알림, 홈 화면 설치는 이런 HTTPS 주소에서만 됩니다.

### 데스크톱 앱에서 옮겨 오기

데스크톱 앱에서 `.nais` 백업을 내보낸 뒤 웹의 설정 → 저장에서 가져오세요. 복원이 끝나면 서버가 자동으로 다시 시작합니다. 업로드 상한은 `NAIS_UPLOAD_LIMIT_MB`(기본 512MB)입니다.

### 업데이트와 롤백

```sh
sudo ./nas-deploy.sh               # 최신 버전으로 업데이트
sudo ./nas-deploy.sh <커밋 SHA>    # 특정 버전으로 실행
```

이미지 태그는 `latest`와 `web` 브랜치의 커밋 SHA(40자)입니다. 새 버전이 DB 형식을 바꿨다면 옛 버전이 그 DB를 열지 못할 수 있습니다. 업데이트하기 전에 백업해 두세요.

## 개발

Node.js 22.13 이상과 `package.json`에 고정된 버전의 pnpm을 씁니다.

서버 데이터 폴더를 `NAIS_DATA_DIR`로 지정해야 합니다. 실제로 쓰는 데이터가 아닌 개발용 폴더를 지정하세요.

```bash
pnpm install
export NAIS_DATA_DIR=/tmp/nais3-dev
pnpm run build:server-all   # 서버와 웹 클라이언트 빌드
pnpm run start:server       # 빌드한 서버 실행 (기본 127.0.0.1:8080)
pnpm run dev:server         # 개발 모드 (http://127.0.0.1:5273)

pnpm run typecheck
pnpm test                   # 단위 테스트와 SQLite 테스트
pnpm run test:server        # 가짜 NovelAI로 서버 생성 흐름 테스트

docker build -f deploy/Dockerfile -t nais3 .
```

| 경로 | 내용 |
|---|---|
| `src/server/` | HTTP 서버와 Electron 대체 모듈 |
| `src/renderer/src/server-client/` | 브라우저용 클라이언트와 PWA |
| `deploy/` | Dockerfile, Compose, 배포 스크립트 |

`main`은 원본을 그대로 따라가는 브랜치이고, 이 포크의 작업은 `web`에 있습니다.

## 원본 프로젝트

NAIS3는 [sunanakgo](https://github.com/sunanakgo)가 만들었습니다. 원본 앱에 대한 문의와 후원은 원작자의 [Discord](https://discord.gg/29XXFxHhyu)와 [Patreon](https://www.patreon.com/c/sunakgo)을 이용해 주세요. Docker·웹 버전에서만 생기는 문제는 이 포크의 문제이니 원작자에게 문의하지 말아 주세요.

원본은 NovelAI API 동작을 이해하는 데 **SDStudio**와 **NAIA 2.0**을 참고했습니다.

## 라이선스

원본과 같은 [GNU General Public License v3.0](LICENSE)으로 배포합니다.
