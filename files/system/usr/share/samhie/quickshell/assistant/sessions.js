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
    "/memory: show what S-bot remembers in every chat\n" +
    "/memory add <note>: add a note (one line, at most 200 characters)\n" +
    "/memory remove N: remove note number N\n" +
    "/compact: summarize the older part of this chat now to free up memory\n" +
    "/sandbox: show S-bot's sandbox and the sites it may reach\n" +
    "/sandbox check: test the sandbox's internet (can take a minute)\n" +
    "/sandbox reset: erase the sandbox and start it fresh\n" +
    "/help: this list";

// Sổ ghi nhớ (bước 3): giới hạn giống script assistant.
var MEMORY_LIMIT = 50;
var MEMORY_WARN = 45;

// Tin bắt đầu bằng "/" + chữ cái là lệnh cho khung chat. Đường dẫn như
// "/etc/fstab là gì?" vẫn là câu hỏi cho model (có "/" thứ hai trong từ đầu).
function isCommand( text ) {
    return /^\/[A-Za-z]+(\s|$)/.test( text );
}

// → { cmd: "clear" | "resume" | "lock" | "memory" | "compact" | "help", n (với /resume N
// và /memory remove N), action ("show" | "add" | "remove"), text (/memory add) }
// Lệnh lạ hay đối số sai → help.
function parseCommand( text ) {
    var parts = text.trim().split( /\s+/ );
    var cmd = parts[ 0 ].slice( 1 ).toLowerCase();
    if ( cmd === "sandbox" ) {
        if ( parts.length === 1 )
            return { cmd: "sandbox", action: "status" };
        if ( parts.length === 2 && parts[ 1 ].toLowerCase() === "reset" )
            return { cmd: "sandbox", action: "reset" };
        if ( parts.length === 2 && parts[ 1 ].toLowerCase() === "check" )
            return { cmd: "sandbox", action: "check" };
        return { cmd: "help" };
    }
    if ( cmd === "memory" ) {
        var sub = ( parts[ 1 ] || "" ).toLowerCase();
        if ( parts.length === 1 )
            return { cmd: "memory", action: "show" };
        if ( sub === "add" )  // giữ nguyên chữ người dùng gõ sau "add"
            return { cmd: "memory", action: "add", text: text.trim().replace( /^\S+\s+\S+\s*/, "" ) };
        if ( sub === "remove" && parts.length === 3 && /^[0-9]{1,2}$/.test( parts[ 2 ] ) )
            return { cmd: "memory", action: "remove", n: parseInt( parts[ 2 ], 10 ) };
        return { cmd: "help" };
    }
    if ( ( cmd === "clear" || cmd === "lock" || cmd === "help" || cmd === "compact" ) && parts.length === 1 )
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
        else if ( m.role === "summary" )  // bản tóm tắt của /compact (compact.js)
            out.push( { role: "summary", content: m.content } );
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
        else if ( m.role === "summary" )
            out.push( { role: "info", text: "Summarized the earlier chat to free up memory" } );
        else if ( m.role === "assistant" ) {
            if ( m.content !== "" )
                out.push( { role: "assistant", text: m.content } );
            var calls = m.tool_calls || [];
            for ( var k = 0; k < calls.length; k++ ) {
                var name = calls[ k ].function ? calls[ k ].function.name : "";
                if ( name === "run_in_sandbox" )
                    out.push( { role: "run", text: sandboxCommand( calls[ k ].function.arguments ) } );
                else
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

// /memory: sổ đánh số, kèm số dòng đã dùng.
function formatMemory( lines ) {
    if ( lines.length === 0 )
        return "Memory is empty. Add a note with /memory add <note>.";
    var out = [ "S-bot remembers this in every chat (" + lines.length + "/" + MEMORY_LIMIT + " lines):" ];
    for ( var i = 0; i < lines.length; i++ )
        out.push( ( i + 1 ) + ". " + lines[ i ] );
    out.push( "Remove one with /memory remove N." );
    return out.join( "\n" );
}

// Sau khi thêm một dòng (count = tổng mới): câu báo, có nhắc khi sắp đầy.
function memoryAdded( count ) {
    var t = "Saved to memory (" + count + "/" + MEMORY_LIMIT + " lines).";
    if ( count >= MEMORY_WARN )
        t += " It's nearly full: remove old notes with /memory remove N.";
    return t;
}
var MEMORY_FULL = "Memory is full (50/50 lines). Remove a note first with /memory remove N.";

// Phần nối sau system prompt. Rỗng khi sổ rỗng.
function memoryBlock( intro, lines ) {
    if ( lines.length === 0 )
        return "";
    var out = intro;
    for ( var i = 0; i < lines.length; i++ )
        out += "\n- " + lines[ i ];
    return out;
}

// Lệnh trong đối số JSON của run_in_sandbox, để hiện trên màn hình.
function sandboxCommand( args ) {
    try {
        var a = JSON.parse( args || "{}" );
        if ( typeof a.command === "string" && a.command.trim() !== "" )
            return a.command.length > 2000 ? a.command.slice( 0, 2000 ) + " …" : a.command;
    } catch ( e ) {}
    return "(no command)";
}
