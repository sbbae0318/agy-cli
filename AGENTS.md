# AGENTS.md — agy-cli

이 저장소는 Google Antigravity CLI(`agy`)용 PTY 임베디드 멀티 세션 Command Center(`agy-cc`)입니다.

## 변경 후 자동 커밋 · 푸시 · 머지 규칙

코드·테스트·문서 수정 작업을 완료하면 **별도 승인 대기 없이** 아래 절차를 자동으로 수행합니다.

1. **타입 체크 및 테스트 검증**
   ```bash
   bunx tsc --noEmit && bun test
   ```
   타입 체크와 모든 테스트가 통과해야 다음 단계로 진행합니다.
2. **커밋**
   - 변경된 파일만 명시적으로 스테이징(`git add <files>`)하고 conventional commit 형식(`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`)으로 커밋합니다.
3. **푸시 및 `main` 머지**
   - **`main` 브랜치에서 직접 작업한 경우**: `git fetch origin`으로 원격 최신 상태를 확인한 뒤 `git push origin main`을 실행합니다.
   - **별도 작업 브랜치(feature/fix 등)에서 작업한 경우**: 작업 브랜치를 `origin`에 푸시한 뒤 `main`으로 머지(로컬 fast-forward/merge 또는 PR 머지)하고 `origin/main`까지 푸시합니다.

### 자동 중단 예외
아래 경우에는 커밋·푸시·머지를 중단하고 사용자에게 즉시 보고합니다.
- 타입 체크 또는 단위 테스트 실패
- 원격 브랜치와의 rebase/merge 충돌
- 민감 정보(토큰, API 키, 개인 설정 파일 등) 포함 의심
- `force-push`나 히스토리 재작성이 필요한 상황

## 로컬 반영 참고

- `~/.local/bin/agy-cc` → `bin/agy-cc`

심볼릭 링크로 연결되어 있어 별도 빌드 없이 반영되며, 실행 중인 백그라운드 데몬에 데몬 코드 변경을 적용하려면 `agy-cc --kill && agy-cc`로 재시작합니다.
