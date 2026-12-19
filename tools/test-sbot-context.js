#!/usr/bin/env node
/*
 * Kiểm tra phần cắt ngữ cảnh của S-bot (quickshell/assistant/context.js),
 * chạy bằng Node, không cần Quickshell hay model.
 *
 *     node tools/test-sbot-context.js
 *
 * Không có model thật ở đây nên "máy chủ" là một hàm đếm token giả (số ký
 * tự × 0,3). Kiểm được: không bao giờ gửi quá ngân sách, không tách lời gọi
 * công cụ khỏi kết quả, cắt đứng yên giữa các câu hỏi. Không kiểm được: số
 * token thật của qwen3.5 và cách llama-server báo usage/lỗi — phải thử trên
 * máy thật.
 */

const fs = require( 'fs' );
const path = require( 'path' );

const src = fs.readFileSync(
    path.join( __dirname, '../files/system/usr/share/samhie/quickshell/assistant/context.js' ),
    'utf8'
).replace( /^\s*\.pragma\s+library\s*$/m, '' );

const C = {};
new Function( 'exports', src + '\n;Object.assign(exports,{plan,turnStarts,isContextError,errorOf,SHRUNK});' )( C );

let failed = 0;
function check( name, ok, detail ) {
    if ( !ok ) { failed++; }
    console.log( `  ${ ok ? 'OK  ' : 'SAI ' } ${ name }${ ok || detail === undefined ? '' : `  (${ detail })` }` );
}

// Giống Assistant.qml: ngữ cảnh 32k, cắt từ 28k xuống 20k.
const CTX = 32768, BUDGET = CTX - 4096, TARGET = Math.round( CTX * 0.625 );
const FIXED = 5200;       // ~ system prompt + định nghĩa 3 công cụ (ký tự)
const REAL = 0.3;         // token/ký tự của "máy chủ" giả
const tokens = msgs => Math.ceil( ( FIXED + JSON.stringify( msgs ).length ) * REAL );

const LOG = 'Jan 01 kernel: something happened in a long log line. '.repeat( 140 ); // ~7.700 ký tự

// Một lượt: câu hỏi, (tuỳ chọn) n vòng công cụ, câu trả lời.
let ids = 0;
function turn( q, rounds, answer ) {
    const out = [ { role: 'user', content: q } ];
    for ( let r = 0; r < rounds; r++ ) {
        const id = 'c' + ( ids++ );
        out.push( { role: 'assistant', content: '', tool_calls: [ { id, type: 'function', function: { name: 'read_journal', arguments: '{}' } } ] } );
        out.push( { role: 'tool', tool_call_id: id, content: LOG } );
    }
    if ( answer !== null )
        out.push( { role: 'assistant', content: answer } );
    return out;
}

// Mọi tool_calls trong phần gửi đi có đủ kết quả ngay sau, mọi kết quả có
// lời gọi của nó; tin đầu là câu hỏi của người dùng.
function pairsOk( msgs ) {
    if ( msgs.length && msgs[ 0 ].role !== 'user' )
        return 'tin đầu là ' + msgs[ 0 ].role;
    let open = new Set();
    for ( const m of msgs ) {
        if ( m.role === 'tool' ) {
            if ( !open.has( m.tool_call_id ) ) return 'kết quả lẻ ' + m.tool_call_id;
            open.delete( m.tool_call_id );
        } else {
            if ( open.size ) return 'lời gọi thiếu kết quả';
            if ( m.tool_calls ) open = new Set( m.tool_calls.map( t => t.id ) );
        }
    }
    return '';
}

// ---- 1. Chat ngắn: gửi nguyên ------------------------------------------
console.log( '\n[1] Chat ngắn gửi nguyên' );
{
    const h = [].concat( turn( 'xin chào', 0, 'Chào bạn!' ), turn( 'máy có lỗi gì không?', 1, 'Không có gì mới.' ), turn( 'cảm ơn', 0, null ) );
    const p = C.plan( h, { start: 0, shrink: 0 }, FIXED, REAL, BUDGET, TARGET, false );
    check( 'giữ start = 0', p.start === 0 );
    check( 'gửi đúng nguyên history', JSON.stringify( p.messages ) === JSON.stringify( h ) );
    check( 'không bỏ lượt nào', p.dropped === 0 );
}

// ---- 2. Chat dài có đọc log: thu gọn kết quả cũ trước -------------------
console.log( '\n[2] Nhiều lần đọc log: thu gọn kết quả cũ, chưa bỏ lượt' );
{
    let h = [];
    for ( let i = 0; i < 14; i++ )
        h = h.concat( turn( 'đọc log lần ' + i, 1, 'Log lần ' + i + ' không có gì lạ.' ) );
    h = h.concat( turn( 'còn gì nữa không?', 0, null ) );
    check( 'gửi nguyên thì vượt ngân sách', tokens( h ) > BUDGET, tokens( h ) );
    const p = C.plan( h, { start: 0, shrink: 0 }, FIXED, REAL, BUDGET, TARGET, false );
    check( 'không bỏ lượt nào (chỉ thu gọn)', p.start === 0, 'start=' + p.start );
    check( 'xuống dưới mục tiêu', tokens( p.messages ) <= TARGET, tokens( p.messages ) );
    check( 'cặp gọi/kết quả còn đủ', pairsOk( p.messages ) === '', pairsOk( p.messages ) );
    check( 'mọi câu trả lời cũ còn nguyên', p.messages.filter( m => m.role === 'assistant' && m.content ).length === 14 );
    const shrunk = p.messages.filter( m => m.content === C.SHRUNK ).length;
    check( 'có kết quả bị thu gọn, cũ trước', shrunk > 0 && p.messages[ 2 ].content === C.SHRUNK, 'thu gọn ' + shrunk );
}

// ---- 3. Rất dài: bỏ lượt cũ nhất ----------------------------------------
console.log( '\n[3] Chat rất dài: bỏ cả lượt cũ' );
{
    let h = [];
    const longAnswer = 'Đây là câu trả lời khá dài về cấu hình máy. '.repeat( 60 );
    for ( let i = 0; i < 40; i++ )
        h = h.concat( turn( 'câu hỏi ' + i, i % 3 === 0 ? 1 : 0, longAnswer ) );
    h = h.concat( turn( 'câu cuối', 0, null ) );
    const p = C.plan( h, { start: 0, shrink: 0 }, FIXED, REAL, BUDGET, TARGET, false );
    check( 'đã bỏ lượt', p.start > 0 && p.dropped > 0, 'bỏ ' + p.dropped );
    check( 'start rơi đúng câu hỏi', h[ p.start ].role === 'user' );
    check( 'xuống dưới mục tiêu', tokens( p.messages ) <= TARGET, tokens( p.messages ) );
    check( 'cặp gọi/kết quả còn đủ', pairsOk( p.messages ) === '', pairsOk( p.messages ) );
    check( 'câu hỏi mới nhất vẫn ở cuối', p.messages[ p.messages.length - 1 ].content === 'câu cuối' );

    // Thêm một lượt nhỏ: vị trí cắt đứng yên (bộ đệm của máy chủ dùng lại được).
    const h2 = h.concat( [ { role: 'assistant', content: 'ok' } ], turn( 'thêm câu nữa', 0, null ) );
    const p2 = C.plan( h2, p, FIXED, REAL, BUDGET, TARGET, false );
    check( 'câu sau không cắt thêm', p2.start === p.start && p2.shrink === p.shrink && p2.dropped === 0 );

    // force (máy chủ báo vượt): bỏ thêm ít nhất một lượt.
    const p3 = C.plan( h2, p, FIXED, REAL, BUDGET, TARGET, true );
    check( 'force bỏ thêm một lượt', p3.start > p.start && p3.dropped >= 1, 'start ' + p.start + '→' + p3.start );
    check( 'force: cặp vẫn đủ', pairsOk( p3.messages ) === '', pairsOk( p3.messages ) );

    // Vị trí cũ hỏng (lớn hơn history, vd sau New chat mà quên đặt lại) vẫn an toàn.
    const p4 = C.plan( turn( 'mới', 0, null ), { start: 99, shrink: 99 }, FIXED, REAL, BUDGET, TARGET, false );
    check( 'vị trí cũ quá lớn → kẹp về lượt cuối', p4.start === 0 && p4.messages.length === 1 );
}

// ---- 4. Một lượt quá nặng: chỉ giữ vòng công cụ mới nhất ----------------
console.log( '\n[4] Một câu hỏi gọi công cụ 4 vòng, mỗi vòng 2 log' );
{
    const h = turn( 'xem hết log', 0, null );
    for ( let r = 0; r < 4; r++ ) {
        const a = 'r' + r + 'a', b = 'r' + r + 'b';
        h.push( { role: 'assistant', content: '', tool_calls: [ a, b ].map( id => ( { id, type: 'function', function: { name: 'read_journal', arguments: '{}' } } ) ) } );
        h.push( { role: 'tool', tool_call_id: a, content: LOG + LOG }, { role: 'tool', tool_call_id: b, content: LOG + LOG } );
    }
    check( 'gửi nguyên thì vượt', tokens( h ) > BUDGET, tokens( h ) );
    const p = C.plan( h, { start: 0, shrink: 0 }, FIXED, REAL, BUDGET, TARGET, false );
    check( 'thu gọn vòng cũ của lượt này', p.cutCurrent );
    check( 'vừa ngân sách', tokens( p.messages ) <= BUDGET, tokens( p.messages ) );
    const lastTwo = p.messages.slice( -2 ).map( m => m.content );
    check( 'vòng mới nhất còn nguyên', lastTwo.every( c => c === LOG + LOG ) );
    check( 'cặp gọi/kết quả còn đủ', pairsOk( p.messages ) === '', pairsOk( p.messages ) );
}

// ---- 5. Mô phỏng 80 câu hỏi liền, tỉ lệ đo lại như Assistant.qml ---------
console.log( '\n[5] Mô phỏng 80 câu hỏi (đo tỉ lệ sau mỗi câu, bắt đầu 0,5)' );
{
    let h = [], st = { start: 0, shrink: 0 }, ratio = 0.5, over = 0, moves = 0, maxSent = 0;
    for ( let i = 0; i < 80; i++ ) {
        h = h.concat( turn( 'câu ' + i + ' ' + 'chữ '.repeat( 20 + ( i * 37 ) % 200 ), 0, null ) );
        let rounds = i % 4 === 1 ? 2 : 0;
        for ( let r = 0; r <= rounds; r++ ) {
            const p = C.plan( h, st, FIXED, ratio, BUDGET, TARGET, false );
            if ( p.start !== st.start || p.shrink !== st.shrink ) moves++;
            st = p;
            const sent = tokens( p.messages );
            maxSent = Math.max( maxSent, sent );
            if ( sent > BUDGET ) over++;
            ratio = sent / ( FIXED + JSON.stringify( p.messages ).length );  // usage.prompt_tokens / ký tự
            if ( r < rounds ) {
                const id = 'x' + i + r;
                h.push( { role: 'assistant', content: '', tool_calls: [ { id, type: 'function', function: { name: 'read_journal', arguments: '{}' } } ] } );
                h.push( { role: 'tool', tool_call_id: id, content: LOG } );
            } else
                h.push( { role: 'assistant', content: 'Trả lời ' + i + ': ' + 'nội dung '.repeat( 40 + ( i * 13 ) % 120 ) } );
        }
        if ( pairsOk( C.plan( h, st, FIXED, ratio, BUDGET, TARGET, false ).messages ) !== '' ) over += 1000;
    }
    check( 'không lần nào gửi quá ngân sách', over === 0, over + ' lần' );
    check( 'số lần cắt ít (bộ đệm dùng lại được)', moves <= 15, moves + ' lần trong ~120 yêu cầu' );
    console.log( `       lớn nhất ${ maxSent } token, cắt ${ moves } lần` );
}

// ---- 6. Nhận lỗi của llama-server ---------------------------------------
console.log( '\n[6] Đọc lỗi máy chủ' );
{
    const body = '{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error","n_prompt_tokens":33012,"n_ctx":32768}}';
    const e = C.errorOf( body );
    check( 'thân lỗi HTTP', e && e.n_prompt_tokens === 33012 && e.n_ctx === 32768 );
    check( 'là lỗi vượt ngữ cảnh', C.isContextError( e ) );
    check( 'dạng "error: {…}" giữa luồng', C.isContextError( C.errorOf( 'error: {"message":"the request exceeds the available context size, try increasing it","type":"invalid_request_error"}' ) ) );
    check( 'dạng "data: {"error":…}"', C.isContextError( C.errorOf( 'data: ' + body ) ) );
    check( 'lỗi khác không phải vượt ngữ cảnh', !C.isContextError( C.errorOf( '{"error":{"code":401,"message":"Invalid API Key","type":"authentication_error"}}' ) ) );
    const chunk = 'data: {"choices":[{"index":0,"delta":{"content":"Chào"}}],"object":"chat.completion.chunk"}';
    check( 'khúc chữ bình thường không phải lỗi', C.errorOf( chunk ) === null );
    check( 'khúc usage không phải lỗi', C.errorOf( 'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":40}}' ) === null );
    check( '[DONE] không phải lỗi', C.errorOf( 'data: [DONE]' ) === null );
}

console.log( failed ? `\n${ failed } kiểm tra SAI.` : '\nTất cả đều đúng.' );
process.exit( failed ? 1 : 0 );
