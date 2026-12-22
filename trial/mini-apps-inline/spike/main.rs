//! What it costs to get a picture into a canvas of Buzz's page: as the body of a
//! custom-scheme answer (what Tauri's `invoke` does), and from shared memory.
use gtk::prelude::*;
use std::os::fd::{AsRawFd, FromRawFd};
use webkit2gtk::*;
const PAGE: &str = r#"<canvas id=c></canvas><script>
const wait=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{ await wait(1000); let out=['native '+typeof buzzFrameCopy]; const has=!!self.buzzFrameCopy;
for (const [w,h] of [[640,480],[640,640],[1280,960],[1280,1280]]) {
 c.width=w;c.height=h; const x=c.getContext('2d'); let f=0,p=0,n=25;
 for(let i=0;i<n;i++){ const a=performance.now(); const b=await (await fetch('bench://localhost/blob/'+(w*h*4))).arrayBuffer(); const m=performance.now();
  x.putImageData(new ImageData(new Uint8ClampedArray(b),w,h),0,0); const e=performance.now(); f+=m-a;p+=e-m; }
 let s=0,g=0; const img=new ImageData(w,h), mine=img.data; if(has) for(let i=0;i<n;i++){ const a=performance.now(); await (await fetch('bench://localhost/blob/40')).arrayBuffer(); const m=performance.now();
  if(!buzzFrameCopy(mine.buffer,w,0,0,w,h)) throw 'refused'; x.putImageData(img,0,0); s+=performance.now()-m; g+=m-a; await new Promise(requestAnimationFrame)}
 out.push(`${w}x${h} fetch ${(f/n).toFixed(1)}+put ${(p/n).toFixed(1)}; shared: signal ${(g/n).toFixed(1)}+copy+put ${(s/n).toFixed(1)}`);
}
document.title='done '+out.join('\n');})().catch(e=>document.title='done '+e)
</script>"#;
fn main() {
    gtk::init().unwrap();
    let fd = unsafe { libc::memfd_create(c"frames".as_ptr(), libc::MFD_ALLOW_SEALING) };
    let file = unsafe { std::fs::File::from_raw_fd(fd) };
    file.set_len(1280 * 1280 * 4).unwrap();
    let web = WebContext::builder()
        .website_data_manager(&WebsiteDataManager::new_ephemeral())
        .build();
    web.set_web_extensions_directory(&std::env::var("EXT").unwrap());
    let path = format!("/proc/{}/fd/{}", std::process::id(), file.as_raw_fd());
    web.set_web_extensions_initialization_user_data(&path.to_variant());
    web.register_uri_scheme("bench", move |r| {
        let uri = r.uri().unwrap();
        if uri.ends_with("poke") {
            use std::os::unix::fs::FileExt;
            file.write_all_at(&[77; 64], 0).unwrap();
        }
        let (body, kind): (Vec<u8>, _) = match uri.rsplit_once("/blob/") {
            Some((_, n)) => (vec![200u8; n.parse().unwrap()], "application/octet-stream"),
            None => (PAGE.into(), "text/html"),
        };
        let n = body.len() as i64;
        let s = gtk::gio::MemoryInputStream::from_bytes(&gtk::glib::Bytes::from_owned(body));
        r.finish(&s, n, Some(kind));
    });
    let v = WebView::builder().web_context(&web).build();
    let w = gtk::Window::new(gtk::WindowType::Toplevel);
    w.set_default_size(1000, 800);
    w.add(&v);
    v.connect_title_notify(|v| {
        let t = v.title().unwrap_or_default();
        if t.starts_with("done") {
            println!("{t}");
            std::process::exit(0)
        }
    });
    v.connect_web_process_terminated(|_, r| {
        println!("renderer ended {r:?}");
        std::process::exit(1)
    });
    if let Some(s) = WebViewExt::settings(&v) {
        s.set_property("enable-write-console-messages-to-stdout", true);
    }
    w.show_all();
    v.load_uri("bench://localhost/");
    gtk::main();
}
