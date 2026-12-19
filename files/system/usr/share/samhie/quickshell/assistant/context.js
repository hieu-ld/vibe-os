/*
 * Cắt ngữ cảnh cho S-bot (Assistant.qml), bước 1 của "Kế hoạch lệnh chat
 * cho S-bot" (2026-12-19).
 *
 * Model chạy với -c 32768 (script assistant). Trước đây mảng history gửi
 * nguyên mỗi lần hỏi → chat dài (nhất là vài lần đọc log, mỗi kết quả tới
 * 8.000 ký tự) vượt 32k và máy chủ báo lỗi, khung chỉ hiện "S-bot couldn't
 * answer". Ở đây chọn phần history gửi đi; history trong bộ nhớ vẫn đủ.
 *
 * Đơn vị là LƯỢT: một câu hỏi của người dùng cùng mọi lời gọi công cụ, kết
 * quả và câu trả lời đi sau nó. Bỏ thì bỏ cả lượt: tách tool_calls khỏi kết
 * quả (role "tool") thì máy chủ báo lỗi.
 *
 * Khi ước tính vượt `budget`:
 *   1. Thu gọn kết quả công cụ của các lượt cũ, từ cũ nhất, thành một dòng
 *      ngắn (giữ tool_call_id nên cặp gọi/kết quả vẫn đủ). Kết quả công cụ là
 *      phần nặng nhất; câu trả lời của S-bot ở lượt đó đã tóm ý rồi.
 *   2. Vẫn còn vượt thì bỏ hẳn lượt cũ nhất, tới khi xuống dưới `target`.
 *   3. Chỉ còn lượt đang hỏi mà vẫn vượt: thu gọn kết quả công cụ của các
 *      vòng trước trong lượt này, chỉ giữ vòng mới nhất.
 * Cắt xuống `target` (thấp hơn `budget` vài nghìn token) chứ không vừa sát
 * `budget`: vị trí cắt đứng yên vài câu hỏi liền, llama-server dùng lại được
 * phần đầu đã tính trong bộ đệm thay vì tính lại cả 20k+ token mỗi câu.
 * Vị trí cắt (start, shrink) chỉ tiến, không lùi, cũng vì lý do đó.
 *
 * Số token là ước tính: số ký tự × tỉ lệ token/ký tự đo được từ lần hỏi
 * trước (usage.prompt_tokens máy chủ trả về). Ước sai thì máy chủ vẫn báo
 * vượt → khung gọi lại với force = true (bỏ thêm ít nhất một lượt), một lần.
 *
 * Kiểm bằng Node, không cần Quickshell: `node tools/test-sbot-context.js`.
 */

.pragma library

var SHRUNK = "(Old tool result left out to save space. Call the tool again if you need it.)";

// Vị trí các câu hỏi của người dùng = chỗ bắt đầu mỗi lượt.
function turnStarts( history ) {
    var out = [];
    for ( var i = 0; i < history.length; i++ )
        if ( history[ i ].role === "user" )
            out.push( i );
    return out;
}

// Lượt kế tiếp sau vị trí i (hoặc lượt cuối nếu không còn).
function nextStart( starts, i ) {
    for ( var k = 0; k < starts.length; k++ )
        if ( starts[ k ] > i )
            return starts[ k ];
    return starts.length ? starts[ starts.length - 1 ] : 0;
}

// Phần history gửi đi: từ `start`; kết quả công cụ trước `shrink` thu gọn;
// cutFrom..cutTo (vòng cũ trong lượt đang hỏi) cũng thu gọn.
function build( history, start, shrink, cutFrom, cutTo ) {
    var out = [];
    for ( var i = start; i < history.length; i++ ) {
        var m = history[ i ];
        if ( m.role === "tool" && ( i < shrink || ( i >= cutFrom && i < cutTo ) ) )
            out.push( { role: "tool", tool_call_id: m.tool_call_id, content: SHRUNK } );
        else
            out.push( m );
    }
    return out;
}

function estimate( messages, fixedChars, tokPerChar ) {
    return Math.ceil( ( fixedChars + JSON.stringify( messages ).length ) * tokPerChar );
}

// st = { start, shrink } của lần trước (cùng cuộc chat). fixedChars: ký tự
// của system prompt + định nghĩa công cụ (gửi kèm mỗi lần, không cắt được).
// Trả về { start, shrink, messages, tokens, dropped (số lượt mới bỏ lần
// này), cutCurrent (đã thu gọn vòng cũ trong lượt đang hỏi) }.
function plan( history, st, fixedChars, tokPerChar, budget, target, force ) {
    var starts = turnStarts( history );
    var last = starts.length ? starts[ starts.length - 1 ] : 0;
    var start = Math.min( Math.max( st.start || 0, 0 ), last );
    var shrink = Math.min( Math.max( st.shrink || 0, start ), last );
    var start0 = start;

    var msgs = build( history, start, shrink, 0, 0 );
    var n = estimate( msgs, fixedChars, tokPerChar );

    if ( n > budget || force ) {
        while ( n > target ) {
            if ( shrink < last )
                shrink = nextStart( starts, shrink );
            else if ( start < last ) {
                start = nextStart( starts, start );
                shrink = Math.max( shrink, start );
            } else
                break;
            msgs = build( history, start, shrink, 0, 0 );
            n = estimate( msgs, fixedChars, tokPerChar );
        }
        // Máy chủ đã báo vượt dù ước tính vừa: bỏ thêm một lượt.
        if ( force && start === start0 && start < last ) {
            start = nextStart( starts, start );
            shrink = Math.max( shrink, start );
            msgs = build( history, start, shrink, 0, 0 );
            n = estimate( msgs, fixedChars, tokPerChar );
        }
    }

    var cutCurrent = false;
    if ( n > budget && start === last ) {
        // Vòng mới nhất = các kết quả sau câu trả lời (tool_calls) cuối cùng.
        var lastAsst = -1;
        for ( var i = history.length - 1; i > last; i-- )
            if ( history[ i ].role === "assistant" ) { lastAsst = i; break; }
        if ( lastAsst > last ) {
            msgs = build( history, start, shrink, last, lastAsst );
            n = estimate( msgs, fixedChars, tokPerChar );
            cutCurrent = true;
        }
    }

    var dropped = 0;
    for ( var k = 0; k < starts.length; k++ )
        if ( starts[ k ] >= start0 && starts[ k ] < start )
            dropped++;

    return { start: start, shrink: shrink, messages: msgs, tokens: n,
             dropped: dropped, cutCurrent: cutCurrent };
}

// Lỗi "vượt ngữ cảnh" của llama-server. Bản mới: type
// "exceed_context_size_error", message "the request exceeds the available
// context size, try increasing it", kèm n_prompt_tokens và n_ctx.
function isContextError( e ) {
    if ( !e )
        return false;
    if ( e.type === "exceed_context_size_error" )
        return true;
    return /exceeds? the available context|context (size|length|window)/i.test( String( e.message || "" ) );
}

// Đọc một dòng máy chủ gửi về mà không phải chữ trả lời: "data: {…}",
// "error: {…}" (bản cũ báo lỗi giữa luồng SSE) hoặc JSON trần (curl
// --fail-with-body in thân lỗi HTTP). Trả về object lỗi hoặc null.
function errorOf( line ) {
    var s = String( line ).trim().replace( /^(data|error):\s*/, "" );
    if ( s.charAt( 0 ) !== "{" )
        return null;
    var j;
    try { j = JSON.parse( s ); } catch ( e ) { return null; }
    if ( j && j.error )
        return typeof j.error === "object" ? j.error : { message: String( j.error ) };
    if ( j && typeof j.message === "string" && j.type )
        return j;
    return null;
}
