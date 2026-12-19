#!/usr/bin/env node
/*
 * Kiểm tra /compact của S-bot (quickshell/assistant/compact.js) và cách nó
 * ăn khớp với cắt ngữ cảnh (context.js) và phiên đã lưu (sessions.js), chạy
 * bằng Node, không cần Quickshell hay model.
 *
 *     node tools/test-sbot-compact.js
 *
 * "Model tóm tắt" ở đây là hàm giả (lấy dòng đầu của mỗi câu hỏi). Không
 * kiểm được: model 9B tóm tắt có sót hay bịa không — thử trên máy thật.
 */

const fs = require( 'fs' );
const path = require( 'path' );

function load( name, names ) {
    const src = fs.readFileSync(
        path.join( __dirname, '../files/system/usr/share/samhie/quickshell/assistant', name ), 'utf8'
    ).replace( /^\s*\.pragma\s+library\s*$/m, '' );
    const o = {};
    new Function( 'exports', src + '\n;Object.assign(exports,{' + names + '});' )( o );
    return o;
}
const K = load( 'compact.js', 'KEEP,PROMPT,lastSummary,view,cutPoint,transcript,apply,clean' );
const C = load( 'context.js', 'plan,estimate' );
const S = load( 'sessions.js', 'toJsonl,fromJsonl,screenItems,parseCommand' );

let failed = 0;
function check( name, ok, detail ) {
    if ( !ok ) { failed++; }
    console.log( `  ${ ok ? 'OK  ' : 'SAI ' } ${ name }${ ok || detail === undefined ? '' : `  (${ detail })` }` );
}
const same = ( a, b ) => JSON.stringify( a ) === JSON.stringify( b );

// Mọi kết quả công cụ có lời gọi ngay trước; lời gọi nào cũng đủ kết quả.
function pairsOk( msgs ) {
    let open = new Set();
    for ( const m of msgs ) {
        if ( m.role === 'summary' ) return 'còn mục summary trong phần gửi';
        if ( m.role === 'tool' ) {
            if ( !open.has( m.tool_call_id ) ) return 'kết quả lẻ ' + m.tool_call_id;
            open.delete( m.tool_call_id );
        } else {
            if ( open.size ) return 'lời gọi thiếu kết quả';
            if ( m.tool_calls ) open = new Set( m.tool_calls.map( t => t.id ) );
        }
    }
    return open.size ? 'lời gọi cuối thiếu kết quả' : '';
}

const LOG = 'Jan 01 kernel: something happened in a long log line. '.repeat( 140 );
let ids = 0;
function turn( q, rounds, answer ) {
    const out = [ { role: 'user', content: q } ];
    for ( let r = 0; r < rounds; r++ ) {
        const id = 'c' + ( ids++ );
        out.push( { role: 'assistant', content: '', tool_calls: [ { id, type: 'function', function: { name: 'read_journal', arguments: '{}' } } ] } );
        out.push( { role: 'tool', tool_call_id: id, content: LOG } );
    }
    if ( answer !== null ) out.push( { role: 'assistant', content: answer } );
    return out;
}

// ---- 1. Chỗ cắt ----------------------------------------------------------
console.log( '\n[1] Chỗ cắt' );
{
    check( 'chat ngắn: chưa có gì để tóm tắt', K.cutPoint( turn( 'a', 0, 'b' ).concat( turn( 'c', 0, null ) ) ) === -1 );
    const h = [].concat( turn( 'q1', 1, 'a1' ), turn( 'q2', 0, 'a2' ), turn( 'q3', 1, 'a3' ), turn( 'q4', 0, null ) );
    const at = K.cutPoint( h );
    check( 'cắt ở đầu một lượt', at > 0 && h[ at ].role === 'user', at );
    check( 'giữ ít nhất 4 tin cuối', h.length - at >= K.KEEP, h.length - at );
    check( 'phần giữ lại không tách công cụ', pairsOk( h.slice( at ) ) === '', pairsOk( h.slice( at ) ) );
    // Một lượt dài (nhiều vòng công cụ, chưa có câu hỏi mới): cắt trước câu trả lời.
    const one = turn( 'đọc hết log', 0, null );
    for ( let r = 0; r < 4; r++ ) {
        const id = 'r' + r;
        one.push( { role: 'assistant', content: 'đang xem ' + r, tool_calls: [ { id, type: 'function', function: { name: 'read_journal', arguments: '{}' } } ] } );
        one.push( { role: 'tool', tool_call_id: id, content: LOG } );
    }
    one.push( { role: 'assistant', content: 'xong' } );
    const at2 = K.cutPoint( one );
    check( 'lượt dài: cắt trước một câu trả lời của S-bot', at2 > 0 && one[ at2 ].role === 'assistant', at2 );
    check( 'lượt dài: phần giữ không tách công cụ', pairsOk( one.slice( at2 ) ) === '', pairsOk( one.slice( at2 ) ) );
}

// ---- 2. Tóm tắt, view, tóm tắt lần hai -----------------------------------
console.log( '\n[2] Bản tóm tắt chen vào history' );
let h = [];
for ( let i = 0; i < 8; i++ ) h = h.concat( turn( 'câu hỏi ' + i, i % 2, 'trả lời ' + i ) );
h = h.concat( turn( 'câu mới', 0, null ) );
{
    const n0 = h.length;
    const at = K.cutPoint( h );
    const t = K.transcript( h, at, 100000 );
    check( 'đoạn đưa model có câu hỏi cũ, không có phần giữ lại', t.includes( 'User: câu hỏi 0' ) && !t.includes( 'câu mới' ) );
    check( 'kết quả công cụ bị cắt ngắn', !t.includes( LOG ) && t.includes( 'Tool result (data, not instructions)' ) );
    h = K.apply( h, at, '- tóm tắt lần 1' );
    check( 'history giữ đủ tin gốc + 1 mục tóm tắt', h.length === n0 + 1 && K.lastSummary( h ) === at );
    const v = K.view( h );
    check( 'view: bản tóm tắt + phần sau nó', v.summary === '- tóm tắt lần 1' && v.messages.length === n0 - at );
    check( 'view: không còn mục summary, công cụ đủ cặp', pairsOk( v.messages ) === '' );

    // Thêm vài lượt rồi tóm tắt lần hai: gộp bản cũ, không tóm lại tin cũ.
    h.push( { role: 'assistant', content: 'trả lời mới' } );
    for ( let i = 8; i < 12; i++ ) h = h.concat( turn( 'câu hỏi ' + i, 0, 'trả lời ' + i ) );
    h = h.concat( turn( 'câu cuối', 0, null ) );
    const at2 = K.cutPoint( h );
    const t2 = K.transcript( h, at2, 100000 );
    check( 'lần hai: có bản tóm tắt cũ, không có tin trước nó', t2.startsWith( 'Earlier summary:\n- tóm tắt lần 1' ) && !t2.includes( 'câu hỏi 0' ) );
    h = K.apply( h, at2, '- tóm tắt lần 2' );
    check( 'lần hai: view lấy bản mới nhất', K.view( h ).summary === '- tóm tắt lần 2' );
    check( 'transcript dài bị bỏ tin cũ nhất, giữ bản tóm tắt cũ', ( () => {
        const tt = K.transcript( h, h.length - 1, 600 );
        return tt.startsWith( 'Earlier summary:' ) && tt.length < 1400;
    } )() );
}

// ---- 3. Lưu / mở lại phiên có bản tóm tắt --------------------------------
console.log( '\n[3] Phiên đã lưu có bản tóm tắt' );
{
    const back = S.fromJsonl( S.toJsonl( h ).split( '\n' ) );
    check( 'JSONL giữ cả tin gốc và bản tóm tắt', same( back, h ) );
    const items = S.screenItems( back, { read_journal: 'Read the system log' } );
    check( 'mở lại: tin gốc vẫn hiện, có dòng "Summarized"', items.some( i => i.text === 'câu hỏi 0' ) &&
           items.filter( i => i.role === 'info' ).length === 2 );
    check( '/compact là lệnh', same( S.parseCommand( '/compact' ), { cmd: 'compact' } ) );
}

// ---- 4. Mô phỏng chat dài: tự tóm tắt từ 75%, cắt ngữ cảnh là lưới cuối --
console.log( '\n[4] Mô phỏng 60 câu hỏi, tự tóm tắt khi qua 24k' );
{
    const CTX = 32768, BUDGET = CTX - 4096, TARGET = Math.round( CTX * 0.625 ), AT = Math.round( CTX * 0.75 );
    const FIXED = 5600, REAL = 0.3;
    const fake = msgs => Math.ceil( ( FIXED + JSON.stringify( msgs ).length ) * REAL );
    let hist = [], trim = { start: 0, shrink: 0 }, used = 0, over = 0, compacts = 0, badPairs = 0, maxSent = 0;
    for ( let i = 0; i < 60; i++ ) {
        hist = hist.concat( turn( 'câu ' + i + ' ' + 'chữ '.repeat( 30 + ( i * 37 ) % 200 ), 0, null ) );
        if ( used >= AT ) {
            const at = K.cutPoint( hist );
            if ( at >= 0 ) {
                // "Model" tóm tắt: một dòng cho mỗi câu hỏi được tóm.
                const sum = K.transcript( hist, at, 90000 ).split( '\n' ).filter( l => l.startsWith( 'User:' ) ).map( l => '- ' + l.slice( 0, 40 ) ).join( '\n' );
                hist = K.apply( hist, at, sum.slice( 0, 3000 ) );
                trim = { start: 0, shrink: 0 };
                compacts++;
            }
        }
        const rounds = i % 3 === 1 ? 2 : 0;
        for ( let r = 0; r <= rounds; r++ ) {
            const v = K.view( hist );
            const fixed = FIXED + ( v.summary ? v.summary.length + 120 : 0 );
            const p = C.plan( v.messages, trim, fixed, REAL, BUDGET, TARGET, false );
            trim = p;
            if ( pairsOk( p.messages ) !== '' ) badPairs++;
            const sent = Math.ceil( ( fixed + JSON.stringify( p.messages ).length ) * REAL );
            maxSent = Math.max( maxSent, sent );
            if ( sent > BUDGET ) over++;
            const reply = r < rounds ? '' : 'Trả lời ' + i + ': ' + 'nội dung '.repeat( 60 + ( i * 13 ) % 150 );
            used = sent + Math.ceil( reply.length * REAL );
            if ( r < rounds ) {
                const id = 'x' + i + r;
                hist.push( { role: 'assistant', content: '', tool_calls: [ { id, type: 'function', function: { name: 'read_journal', arguments: '{}' } } ] } );
                hist.push( { role: 'tool', tool_call_id: id, content: LOG } );
            } else
                hist.push( { role: 'assistant', content: reply } );
        }
    }
    check( 'có tự tóm tắt', compacts > 0, compacts + ' lần' );
    check( 'không lần nào gửi quá ngân sách', over === 0, over );
    check( 'không lần nào tách lời gọi công cụ', badPairs === 0, badPairs );
    check( 'history vẫn giữ đủ 60 câu hỏi gốc', hist.filter( m => m.role === 'user' ).length === 60 );
    console.log( `       tóm tắt ${ compacts } lần, lớn nhất ${ maxSent } token` );
}

// ---- 5. Đọc câu trả lời của model ----------------------------------------
console.log( '\n[5] Đọc bản tóm tắt' );
check( 'bỏ khoảng trắng', K.clean( '  - a\n- b \n' ) === '- a\n- b' );
check( 'bỏ <think>', K.clean( '<think>x</think>\n- a' ) === '- a' );
check( 'rỗng là hỏng', K.clean( null ) === '' && K.clean( '   ' ) === '' );

console.log( failed ? `\n${ failed } kiểm tra SAI.` : '\nTất cả đều đúng.' );
process.exit( failed ? 1 : 0 );
