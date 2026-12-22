//! How often WebKit runs an animation: `raf <never|always> <top|frame> <interval|raf>`.
use gtk::prelude::*;
use webkit2gtk::*;
fn main() {
    let args: Vec<String> = std::env::args().collect();
    gtk::init().unwrap();
    let web = WebContext::builder()
        .website_data_manager(&WebsiteDataManager::new_ephemeral())
        .build();
    let page = r#"<body style="margin:0"><canvas id=c width=640 height=480></canvas><script>const x=c.getContext('2d');let n=0;
      function f(t){n++;x.fillStyle='hsl('+n%360+',50%,50%)';x.fillRect(0,0,640,480);requestAnimationFrame(f)}requestAnimationFrame(f);
      setTimeout(()=>{const a=n,t=performance.now();setTimeout(()=>{const v=((n-a)/(performance.now()-t)*1000).toFixed(1);(parent===self?self:parent).postMessage(v,'*')},2500)},1000);
      onmessage=e=>document.title='fps '+e.data;</script>"#;
    let shell = r#"<iframe sandbox="allow-scripts" src="bench://localhost/app" style="border:0;width:640px;height:480px"></iframe><script>onmessage=e=>document.title='fps '+e.data</script>"#;
    let framed = args[2] == "frame";
    web.register_uri_scheme("bench", move |r| {
        let body = if framed && !r.uri().unwrap().ends_with("app") {
            shell
        } else {
            page
        };
        let s = gtk::gio::MemoryInputStream::from_bytes(&gtk::glib::Bytes::from_static(
            body.as_bytes(),
        ));
        r.finish(&s, body.len() as i64, Some("text/html"));
    });
    let v = WebView::builder().web_context(&web).build();
    webkit2gtk::SettingsExt::set_hardware_acceleration_policy(
        &WebViewExt::settings(&v).unwrap(),
        match args[1].as_str() {
            "never" => HardwareAccelerationPolicy::Never,
            _ => HardwareAccelerationPolicy::Always,
        },
    );
    let w = gtk::Window::new(gtk::WindowType::Toplevel);
    w.set_default_size(660, 500);
    w.add(&v);
    v.connect_title_notify(move |v| {
        println!("{:?} {}", &args[1..], v.title().unwrap());
        std::process::exit(0)
    });
    w.show_all();
    v.load_uri("bench://localhost/");
    gtk::main();
}
