/*
 * Phiên chat đã lưu và lệnh "/" của S-bot (Assistant.qml), bước 2 của "Kế
 * hoạch lệnh chat cho S-bot" (2026-12-19). Phần đọc ghi file và mã hoá nằm
 * trong script assistant (`assistant chat …`); đây chỉ là phần thuần JS:
 * đọc lệnh, đổi history ↔ JSONL, dựng lại màn hình từ history.
 *
 * Kiểm bằng Node, không cần Quickshell: `node tools/test-sbot-sessions.js`.
 */

.pragma library

var HELP = "Commands:\n" +
    "/clear: save this chat and start a new one\n" +
    "/resume: list your last 5 saved chats\n" +
    "/resume N: open saved chat number N\n" +
    "/lock: lock saved chats (asks for your password again)\n" +
    "/help: this list";

// Tin bắt đầu bằng "/" + chữ cái là lệnh cho khung chat. Đường dẫn như
// "/etc/fstab là gì?" vẫn là câu hỏi cho model (có "/" thứ hai trong từ đầu).
function isCommand( text ) {
    return /^\/[A-Za-z]+(\s|$)/.test( text );
}

// → { cmd: "clear" | "resume" | "lock" | "help", n (với /resume N) }
// Lệnh lạ hay đối số sai → help.
function parseCommand( text ) {
    var parts = text.trim().split( /\s+/ );
    var cmd = parts[ 0 ].slice( 1 ).toLowerCase();
    if ( ( cmd === "clear" || cmd === "lock" || cmd === "help" ) && parts.length === 1 )
        return { cmd: cmd };
    if ( cmd === "resume" && parts.length === 1 )
        return { cmd: "resume", n: 0 };
    if ( cmd === "resume" && parts.length === 2 && /^[1-5]$/.test( parts[ 1 ] ) )
        return { cmd: "resume", n: parseInt( parts[ 1 ], 10 ) };
    return { cmd: "help" };
}

// Tên phiên = lúc hỏi câu đầu, giờ máy: yyyyMMdd-HHmmss (script kiểm đúng
// mẫu này trước khi dùng làm tên file).
function newName( d ) {
    function p( n ) { return ( n < 10 ? "0" : "" ) + n; }
    return "" + d.getFullYear() + p( d.getMonth() + 1 ) + p( d.getDate() ) + "-" +
        p( d.getHours() ) + p( d.getMinutes() ) + p( d.getSeconds() );
}

// history → JSONL, mỗi tin một dòng. JSON.stringify thoát "\n" và "\r"
// trong chữ nên một tin không bao giờ vỡ thành hai dòng.
function toJsonl( history ) {
    var out = "";
    for ( var i = 0; i < history.length; i++ )
        out += JSON.stringify( history[ i ] ) + "\n";
    return out;
}

// Dòng JSONL (script đã giải mã) → history. Bỏ dòng hỏng và tin không đúng
// dạng; chỉ giữ các trường máy chủ cần.
function fromJsonl( lines ) {
    var out = [];
    for ( var i = 0; i < lines.length; i++ ) {
        var s = String( lines[ i ] ).trim();
        if ( s === "" )
            continue;
        var m;
        try { m = JSON.parse( s ); } catch ( e ) { continue; }
        if ( !m || typeof m.content !== "string" )
            continue;
        if ( m.role === "user" )
            out.push( { role: "user", content: m.content } );
        else if ( m.role === "assistant" ) {
            var a = { role: "assistant", content: m.content };
            if ( Array.isArray( m.tool_calls ) && m.tool_calls.length > 0 )
                a.tool_calls = m.tool_calls;
            out.push( a );
        } else if ( m.role === "tool" && typeof m.tool_call_id === "string" )
            out.push( { role: "tool", tool_call_id: m.tool_call_id, content: m.content } );
    }
    return out;
}

// history → các dòng trên màn hình ({ role, text } như ListModel `chat`):
// câu hỏi, câu trả lời, và dòng nhỏ cho mỗi lần dùng công cụ.
function screenItems( history, toolNotes ) {
    var out = [];
    for ( var i = 0; i < history.length; i++ ) {
        var m = history[ i ];
        if ( m.role === "user" )
            out.push( { role: "user", text: m.content } );
        else if ( m.role === "assistant" ) {
            if ( m.content !== "" )
                out.push( { role: "assistant", text: m.content } );
            var calls = m.tool_calls || [];
            for ( var k = 0; k < calls.length; k++ ) {
                var name = calls[ k ].function ? calls[ k ].function.name : "";
                out.push( { role: "note", text: toolNotes[ name ] || ( "Used " + name ) } );
            }
        }
    }
    return out;
}

// Dòng của `assistant chat list`: "số<TAB>tên<TAB>giờ<TAB>câu hỏi đầu".
function parseList( lines ) {
    var out = [];
    for ( var i = 0; i < lines.length; i++ ) {
        var f = String( lines[ i ] ).split( "\t" );
        if ( f.length < 4 || !/^[0-9]{8}-[0-9]{6}$/.test( f[ 1 ] ) )
            continue;
        out.push( { n: parseInt( f[ 0 ], 10 ), name: f[ 1 ], time: f[ 2 ], title: f.slice( 3 ).join( " " ) } );
    }
    return out;
}

function formatList( list, current ) {
    if ( list.length === 0 )
        return "No saved chats yet.";
    var lines = [ "Saved chats, newest first:" ];
    for ( var i = 0; i < list.length; i++ )
        lines.push( list[ i ].n + ". " + list[ i ].time + "  " + list[ i ].title +
                    ( list[ i ].name === current ? "  (open now)" : "" ) );
    lines.push( "Type /resume N to open one." );
    return lines.join( "\n" );
}
