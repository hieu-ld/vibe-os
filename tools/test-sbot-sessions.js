#!/usr/bin/env node
/*
 * Kiểm tra phần phiên chat đã lưu của S-bot: quickshell/assistant/sessions.js
 * (lệnh "/", history ↔ JSONL) và `assistant chat …` trong script (mã hoá
 * bằng gpg, giữ 5 phiên), chạy bằng Node, không cần Quickshell hay model.
 *
 *     node tools/test-sbot-sessions.js
 *
 * Phần script chạy trong một HOME tạm (không đụng file thật), cần gpg và
 * python3. Không kiểm được: ô mật khẩu và các nút trong Quickshell.
 */

const fs = require( 'fs' );
const os = require( 'os' );
const path = require( 'path' );
const { spawnSync } = require( 'child_process' );

const repo = path.join( __dirname, '..' );
const src = fs.readFileSync(
    path.join( repo, 'files/system/usr/share/samhie/quickshell/assistant/sessions.js' ), 'utf8'
).replace( /^\s*\.pragma\s+library\s*$/m, '' );
const S = {};
new Function( 'exports', src + '\n;Object.assign(exports,{HELP,isCommand,parseCommand,newName,toJsonl,fromJsonl,screenItems,parseList,formatList,formatMemory,memoryAdded,memoryBlock,MEMORY_FULL,sandboxCommand});' )( S );

let failed = 0;
function check( name, ok, detail ) {
    if ( !ok ) { failed++; }
    console.log( `  ${ ok ? 'OK  ' : 'SAI ' } ${ name }${ ok || detail === undefined ? '' : `  (${ detail })` }` );
}
const same = ( a, b ) => JSON.stringify( a ) === JSON.stringify( b );

// ---- 1. Lệnh "/" --------------------------------------------------------
console.log( '\n[1] Đọc lệnh' );
check( '/clear là lệnh', S.isCommand( '/clear' ) && same( S.parseCommand( '/clear' ), { cmd: 'clear' } ) );
check( '/resume', same( S.parseCommand( '/resume' ), { cmd: 'resume', n: 0 } ) );
check( '/resume 3', same( S.parseCommand( '/resume  3 ' ), { cmd: 'resume', n: 3 } ) );
check( '/RESUME 2 (chữ hoa)', same( S.parseCommand( '/RESUME 2' ), { cmd: 'resume', n: 2 } ) );
check( '/resume 9 → help', S.parseCommand( '/resume 9' ).cmd === 'help' );
check( '/resume abc → help', S.parseCommand( '/resume abc' ).cmd === 'help' );
check( '/lock', S.parseCommand( '/lock' ).cmd === 'lock' );
check( '/xyz → help', S.isCommand( '/xyz' ) && S.parseCommand( '/xyz' ).cmd === 'help' );
check( '"/etc/fstab là gì?" là câu hỏi', !S.isCommand( '/etc/fstab là gì?' ) );
check( '"/" trơn là câu hỏi', !S.isCommand( '/' ) && !S.isCommand( '/ abc' ) );
check( 'câu thường không phải lệnh', !S.isCommand( 'máy có lỗi /clear không' ) );
check( '/memory', same( S.parseCommand( '/memory' ), { cmd: 'memory', action: 'show' } ) );
check( '/memory add giữ nguyên chữ', same( S.parseCommand( '/Memory  ADD  Mình thích  câu ngắn ' ), { cmd: 'memory', action: 'add', text: 'Mình thích  câu ngắn' } ) );
check( '/memory add rỗng', same( S.parseCommand( '/memory add' ), { cmd: 'memory', action: 'add', text: '' } ) );
check( '/memory remove 12', same( S.parseCommand( '/memory remove 12' ), { cmd: 'memory', action: 'remove', n: 12 } ) );
check( '/memory remove x → help', S.parseCommand( '/memory remove x' ).cmd === 'help' );
check( '/memory xoá → help', S.parseCommand( '/memory xoá 1' ).cmd === 'help' );
check( '/sandbox', same( S.parseCommand( '/sandbox' ), { cmd: 'sandbox', action: 'status' } ) && same( S.parseCommand( '/sandbox Reset' ), { cmd: 'sandbox', action: 'reset' } ) );
check( '/sandbox lạ → help', S.parseCommand( '/sandbox rm -rf' ).cmd === 'help' );
check( 'lệnh hộp cát hiện nguyên văn', S.sandboxCommand( JSON.stringify( { command: "echo 'hi' && ls" } ) ) === "echo 'hi' && ls" && S.sandboxCommand( '{bad' ) === '(no command)' );
check( 'mở lại phiên: lệnh hộp cát thành dòng "run"', same( S.screenItems( [ { role: 'assistant', content: '', tool_calls: [ { id: 'a', function: { name: 'run_in_sandbox', arguments: '{"command":"ls"}' } } ] } ], {} ), [ { role: 'run', text: 'ls' } ] ) );
check( 'tên phiên', S.newName( new Date( 2026, 11, 19, 9, 5, 7 ) ) === '20261219-090507' );

// ---- 2. history ↔ JSONL, dựng lại màn hình ------------------------------
console.log( '\n[2] history ↔ JSONL' );
const hist = [
    { role: 'user', content: 'máy có lỗi gì?\ndòng hai\r\ncó \u2028 lạ' },
    { role: 'assistant', content: '', tool_calls: [ { id: 'c1', type: 'function', function: { name: 'read_journal', arguments: '{}' } } ] },
    { role: 'tool', tool_call_id: 'c1', content: 'log…\n"trích"' },
    { role: 'assistant', content: 'Không có lỗi mới.' },
];
const jsonl = S.toJsonl( hist );
check( 'mỗi tin một dòng', jsonl.split( '\n' ).length === hist.length + 1 );
check( 'đọc lại y nguyên', same( S.fromJsonl( jsonl.split( '\n' ) ), hist ) );
check( 'bỏ dòng hỏng và tin lạ', same( S.fromJsonl( [ 'rác', '{"role":"system","content":"x"}', '{"role":"user"}', '', jsonl.split( '\n' )[ 0 ] ] ), [ hist[ 0 ] ] ) );
const items = S.screenItems( hist, { read_journal: 'Read the system log' } );
check( 'màn hình: câu hỏi, dòng công cụ, câu trả lời', same( items.map( i => i.role ), [ 'user', 'note', 'assistant' ] ) && items[ 1 ].text === 'Read the system log' );

// ---- 3. Danh sách -------------------------------------------------------
console.log( '\n[3] Danh sách /resume' );
const list = S.parseList( [ '1\t20261219-160007\t2026-12-19 16:20\tcâu hỏi số 7', 'hỏng', '2\t../x\t2026\tt' ] );
check( 'đọc dòng đúng, bỏ dòng sai', list.length === 1 && list[ 0 ].name === '20261219-160007' && list[ 0 ].n === 1 );
check( 'đánh dấu phiên đang mở', S.formatList( list, '20261219-160007' ).includes( '(open now)' ) );
check( 'rỗng', S.formatList( [], '' ) === 'No saved chats yet.' );

// ---- 3b. Sổ ghi nhớ (chữ hiện ra) ---------------------------------------
console.log( '\n[3b] Sổ ghi nhớ' );
check( 'sổ rỗng', S.formatMemory( [] ).startsWith( 'Memory is empty' ) );
check( 'sổ đánh số, đếm dòng', S.formatMemory( [ 'a', 'b' ] ).includes( '(2/50 lines)' ) && S.formatMemory( [ 'a', 'b' ] ).includes( '2. b' ) );
check( 'dưới 45 không nhắc', !S.memoryAdded( 44 ).includes( 'nearly full' ) );
check( 'từ 45 nhắc sắp đầy', S.memoryAdded( 45 ).includes( 'nearly full' ) && S.memoryAdded( 50 ).includes( '50/50' ) );
check( 'khối system prompt rỗng khi sổ rỗng', S.memoryBlock( '\nX:', [] ) === '' );
check( 'khối system prompt', S.memoryBlock( '\nX:', [ 'a', 'b' ] ) === '\nX:\n- a\n- b' );

// ---- 4. Script: lưu, liệt kê, mở lại (gpg thật, HOME tạm) ----------------
console.log( '\n[4] Script assistant chat (gpg)' );
const helper = path.join( repo, 'files/system/usr/libexec/samhie/assistant' );
const home = fs.mkdtempSync( path.join( os.tmpdir(), 'sbot-sessions-' ) );
const env = { ...process.env, HOME: home };
delete env.XDG_STATE_HOME;
function run( args, input ) {
    const r = spawnSync( helper, [ 'chat', ...args ], { input, env, encoding: 'utf8' } );
    const lines = r.stdout.replace( /\n+$/, '' ).split( '\n' );
    return { status: lines.pop(), lines };
}
if ( spawnSync( 'gpg', [ '--version' ] ).status !== 0 ) {
    console.log( '  (bỏ qua: không có gpg)' );
} else {
    const pw = 'mật khẩu thử';
    check( 'chưa đặt mật khẩu', run( [ 'state' ], '' ).status === 'new' );
    check( 'đặt mật khẩu', run( [ 'unlock' ], pw + '\n' ).status === 'ok' );
    check( 'đã đặt', run( [ 'state' ], '' ).status === 'set' );
    check( 'sai mật khẩu', run( [ 'unlock' ], 'sai\n' ).status === 'wrong' );
    check( 'mật khẩu rỗng bị từ chối', run( [ 'unlock' ], '\n' ).status.startsWith( 'error' ) );
    check( 'lưu', run( [ 'save', '20261219-100000' ], pw + '\n' + jsonl ).status === 'ok' );
    check( 'lưu bằng mật khẩu sai bị từ chối', run( [ 'save', '20261219-100001' ], 'sai\n' + jsonl ).status === 'wrong' );
    check( 'tên lạ bị từ chối', run( [ 'save', '../../x' ], pw + '\n' + jsonl ).status.startsWith( 'error' ) );
    const chats = path.join( home, '.local/state/samhie/assistant/chats' );
    const onDisk = fs.readdirSync( chats ).map( f => fs.readFileSync( path.join( chats, f ) ).toString( 'latin1' ) ).join( '' );
    check( 'trên đĩa không có chữ thường', !onDisk.includes( 'read_journal' ) && !onDisk.includes( 'role' ) );
    check( 'thư mục chỉ chủ đọc được (0700)', ( fs.statSync( chats ).mode & 0o777 ) === 0o700 );
    const back = run( [ 'load', '20261219-100000' ], pw + '\n' );
    check( 'mở lại y nguyên', back.status === 'ok' && same( S.fromJsonl( back.lines ), hist ) );
    check( 'mở bằng mật khẩu sai', run( [ 'load', '20261219-100000' ], 'sai\n' ).status === 'wrong' );

    // 7 phiên → giữ 5 phiên sửa gần nhất (phiên ở trên coi như sửa 20 phút trước).
    const old = new Date( Date.now() - 20 * 60000 );
    fs.utimesSync( path.join( chats, '20261219-100000.jsonl.gpg' ), old, old );
    for ( let i = 1; i <= 7; i++ ) {
        run( [ 'save', '20261220-00000' + i ], pw + '\n' + S.toJsonl( [ { role: 'user', content: 'phiên ' + i } ] ) );
        const t = new Date( Date.now() - ( 10 - i ) * 60000 );
        fs.utimesSync( path.join( chats, '20261220-00000' + i + '.jsonl.gpg' ), t, t );
    }
    const l = run( [ 'list' ], pw + '\n' );
    const parsed = S.parseList( l.lines );
    check( 'giữ đúng 5 phiên', l.status === 'ok' && parsed.length === 5, parsed.length );
    check( 'mới sửa trước, tên = câu hỏi đầu', parsed[ 0 ] && parsed[ 0 ].title === 'phiên 7' && parsed[ 4 ].title === 'phiên 3', JSON.stringify( parsed.map( p => p.title ) ) );
    check( 'file .gpg còn 5', fs.readdirSync( chats ).filter( f => f.endsWith( '.jsonl.gpg' ) ).length === 5 );
    // Giờ máy bị lùi: phiên vừa lưu cũ hơn các phiên khác vẫn không bị xoá.
    const future = new Date( Date.now() + 3600000 );
    for ( const f of fs.readdirSync( chats ).filter( f => f.endsWith( '.jsonl.gpg' ) ) )
        fs.utimesSync( path.join( chats, f ), future, future );
    run( [ 'save', '20261221-000000' ], pw + '\n' + S.toJsonl( [ { role: 'user', content: 'giờ lùi' } ] ) );
    const kept = fs.readdirSync( chats ).filter( f => f.endsWith( '.jsonl.gpg' ) );
    check( 'giờ lùi: phiên vừa lưu vẫn còn, tổng 5', kept.includes( '20261221-000000.jsonl.gpg' ) && kept.length === 5, kept.join( ' ' ) );
    check( 'current = phiên lưu cuối', fs.readFileSync( path.join( chats, 'current' ), 'utf8' ).trim() === '20261221-000000' );

    // ---- 5. Sổ ghi nhớ (script) ----
    console.log( '\n[5] Script assistant memory' );
    const mem = ( args, input ) => {
        const r = spawnSync( helper, [ 'memory', ...args ], { input, env, encoding: 'utf8' } );
        const lines = r.stdout.replace( /\n+$/, '' ).split( '\n' );
        return { status: lines.pop(), lines };
    };
    check( 'sổ rỗng', same( mem( [ 'show' ], '' ), { status: 'ok', lines: [] } ) );
    const a1 = mem( [ 'add' ], 'Mình tên Rogg,\t  thích câu ngắn\n' );
    check( 'thêm, gộp khoảng trắng, báo tổng', a1.status === 'ok' && a1.lines[ 0 ] === '1' );
    check( 'đọc lại', same( mem( [ 'show' ], '' ).lines, [ 'Mình tên Rogg, thích câu ngắn' ] ) );
    check( 'rỗng bị từ chối', mem( [ 'add' ], '   \n' ).status.startsWith( 'error' ) );
    check( 'quá 200 ký tự bị từ chối', mem( [ 'add' ], 'ầ'.repeat( 201 ) + '\n' ).status.startsWith( 'error: too long' ) );
    check( 'đúng 200 ký tự có dấu thì được', mem( [ 'add' ], 'ầ'.repeat( 200 ) + '\n' ).status === 'ok' );
    check( 'ký tự điều khiển bị bỏ', mem( [ 'add' ], 'a\u0007b\u001b[31mc\n' ).status === 'ok' && mem( [ 'show' ], '' ).lines[ 2 ] === 'ab[31mc' );
    for ( let i = 4; i <= 50; i++ ) mem( [ 'add' ], 'dòng ' + i + '\n' );
    check( 'đủ 50 dòng thì từ chối', mem( [ 'add' ], 'thừa\n' ).status === 'full' && mem( [ 'show' ], '' ).lines.length === 50 );
    const r1 = mem( [ 'remove', '1' ] );
    check( 'xoá dòng 1, in lại dòng đã xoá', r1.status === 'ok' && r1.lines[ 0 ] === 'Mình tên Rogg, thích câu ngắn' && mem( [ 'show' ], '' ).lines.length === 49 );
    check( 'xoá số không có', mem( [ 'remove', '99' ] ).status.startsWith( 'error' ) && mem( [ 'remove', '../x' ] ).status.startsWith( 'error' ) );
    const memFile = path.join( home, '.local/state/samhie/assistant/memory.md' );
    check( 'memory.md chỉ chủ đọc được (0600)', ( fs.statSync( memFile ).mode & 0o777 ) === 0o600 );
    fs.rmSync( home, { recursive: true, force: true } );
}

console.log( failed ? `\n${ failed } kiểm tra SAI.` : '\nTất cả đều đúng.' );
process.exit( failed ? 1 : 0 );
