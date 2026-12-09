// ============================================================
//  주소 확인 — '확인필요' 행만 Claude에게 다시 묻기 (2026-12-09)
//  - AddressCheck.js가 시트에 넣기 직전에 부른다
//  - 카카오로 판단이 안 된 행만 "쉼표 앞 주소와 상세주소가 같은 곳인가"를 묻는다
//      같음 → 칸 비움(통과) / 다름 → 불일치 / 모름·오류 → 확인필요 그대로
//  - Claude에게는 주소 글자와 카카오 조회 메모만 보낸다(이름·연락처 없음)
//  - 키가 없거나 시간이 모자라면 묻지 않고 확인필요 그대로 둔다
// ============================================================

var AI_KEY_PROP = 'ANTHROPIC_API_KEY';   // Claude API 키 — 스크립트 속성에 둔다(공개 저장소라 코드에 쓰지 않음)
var AI_MODEL = 'claude-opus-5-5';
var AI_URL = 'https://api.anthropic.com/v1/messages';
var AI_BATCH = 10;                       // 동시에 묻는 행 수
var AI_START_LIMIT_MS = 5 * 60 * 1000;   // 메뉴 누른 뒤 이 시간이 지났으면 묻지 않는다(앱스크립트 6분 제한)

var AI_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['같음', '다름', '모름'] },
    reason: { type: 'string' }
  },
  required: ['verdict', 'reason'],
  additionalProperties: false
};

var AI_SYSTEM =
  '한국 자격증 우편 배송 전에 주소를 확인하는 일을 돕습니다.\n' +
  '주소는 "쉼표 앞 = 고객이 주소 검색으로 고른 주소, 쉼표 뒤 = 고객이 직접 쓴 상세주소"입니다.\n' +
  '두 부분이 같은 곳(같은 건물 또는 같은 번지)을 가리키는지 판단하세요.\n' +
  '- 상세주소에 동·호·층·건물명·받을 곳(경비실 등)만 있으면 같음입니다.\n' +
  '- 상세주소에 다시 적은 도로명·지번이 쉼표 앞 주소와 같은 건물·같은 번지이면 같음입니다. 행정리 번호(○○1리)나 띄어쓰기·오타 차이는 무시하세요.\n' +
  '- 다른 번지·다른 도로명 건물·다른 마을을 가리키면 다름입니다.\n' +
  '- 도로명과 지번이 같은 건물인지 확실히 알 수 없으면 모름입니다. 잘못 보내는 것이 더 큰 문제이니 추측으로 같음이라고 하지 마세요.\n' +
  'reason은 상담원이 바로 이해할 한국어 한 문장으로 쓰세요.';

function aiPrompt_(r) {
  var sp = split_(r.a);
  return '주소 전체: ' + r.a + '\n' +
         '쉼표 앞: ' + sp[0] + '\n' +
         '상세주소: ' + (sp[1] || '(없음)') + '\n' +
         '카카오 조회 메모: ' + (r.note || '(없음)');
}

function aiRequest_(r, key) {
  return {
    url: AI_URL,
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': key,
      'anthropic-version': '2026-10-21',
      'anthropic-beta': 'server-side-fallback-2026-07-01'
    },
    payload: JSON.stringify({
      model: AI_MODEL,
      max_tokens: 4000,
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: AI_SCHEMA } },
      system: AI_SYSTEM,
      messages: [{ role: 'user', content: aiPrompt_(r) }]
    }),
    muteHttpExceptions: true
  };
}

// 응답 → { verdict, reason }. 못 읽으면 null
function aiParse_(res) {
  if (!res || res.getResponseCode() !== 200) return null;
  var body = JSON.parse(res.getContentText('UTF-8'));
  if (body.stop_reason !== 'end_turn') return null;   // refusal·max_tokens 등은 믿지 않는다
  var text = (body.content || []).filter(function(b) { return b.type === 'text'; })
                                 .map(function(b) { return b.text; }).join('');
  try {
    var v = JSON.parse(text);
    if (['같음', '다름', '모름'].indexOf(v.verdict) < 0) return null;
    return { verdict: v.verdict, reason: String(v.reason || '') };
  } catch (e) {
    return null;
  }
}

// results 중 확인필요 행을 고쳐 쓴다. 결과 창에 쓸 요약을 돌려준다
function addrAskAI_(results, started) {
  var out = { asked: 0, same: [], diff: [], unsure: [], skip: '' };
  var todo = results.filter(function(r) { return r.res === '확인필요'; });
  if (!todo.length) return out;
  var key = PropertiesService.getScriptProperties().getProperty(AI_KEY_PROP);
  if (!key) { out.skip = 'AI 키가 없어 묻지 않음'; return out; }

  for (var i = 0; i < todo.length; i += AI_BATCH) {
    if (Date.now() - started > AI_START_LIMIT_MS) {
      out.skip = '시간이 모자라 ' + (todo.length - i) + '행은 묻지 않음';
      break;
    }
    var batch = todo.slice(i, i + AI_BATCH);
    var res;
    try {
      res = UrlFetchApp.fetchAll(batch.map(function(r) { return aiRequest_(r, key); }));
    } catch (err) {
      res = batch.map(function() { return null; });
    }
    batch.forEach(function(r, k) {
      out.asked++;
      var v = null;
      try { v = aiParse_(res[k]); } catch (e) { v = null; }
      if (!v || v.verdict === '모름') {
        out.unsure.push([r.row, v ? v.reason : 'AI 답을 받지 못함']);
        return;
      }
      r.note += ' / AI: ' + v.verdict + ' — ' + v.reason;
      if (v.verdict === '같음') { r.res = ''; out.same.push([r.row, v.reason]); }
      else { r.res = '불일치'; out.diff.push([r.row, v.reason]); }
    });
  }
  return out;
}
