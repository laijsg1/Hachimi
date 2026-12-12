use tauri::http::{header, Method, Request, Response, StatusCode};

pub const WIDGET_HOST_SCHEME: &str = "hachimi-widget";
pub const WIDGET_HOST_HTML: &str = include_str!("../../../web/public/widget-host.html");
pub const WIDGET_HOST_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none';";

pub fn handle_request(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let method = request.method();
    if method != Method::GET && method != Method::HEAD {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(b"Method Not Allowed".to_vec())
            .expect("build 405 widget host response");
    }

    let path = request.uri().path();
    if path != "/widget-host.html" && path != "/" && !path.is_empty() {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(b"Not Found".to_vec())
            .expect("build 404 widget host response");
    }

    let body = if method == Method::HEAD {
        Vec::new()
    } else {
        WIDGET_HOST_HTML.as_bytes().to_vec()
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, WIDGET_HOST_CSP)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header("X-DNS-Prefetch-Control", "off")
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .expect("build widget host response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_widget_host_with_strict_sandbox_csp_and_html_content_type() {
        let req = Request::builder()
            .method(Method::GET)
            .uri("hachimi-widget://localhost/widget-host.html")
            .body(Vec::new())
            .expect("build request");

        let resp = handle_request(req);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        let csp = resp
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|v| v.to_str().ok())
            .expect("csp header present");
        assert_eq!(csp, WIDGET_HOST_CSP);
        assert!(csp.contains("default-src 'none'"));
        assert!(csp.contains("script-src 'unsafe-inline'"));
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("frame-src 'none'"));
        assert!(!csp.contains("default-src 'self'"));
        assert_eq!(
            resp.headers()
                .get(header::X_CONTENT_TYPE_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            resp.headers()
                .get("X-DNS-Prefetch-Control")
                .and_then(|v| v.to_str().ok()),
            Some("off")
        );
        let body = String::from_utf8(resp.body().clone()).expect("utf8 html");
        assert!(body.contains("hachimi:widget-init"));
        assert!(body.contains("ui/notifications/render"));
    }

    #[test]
    fn rejects_unknown_paths_and_non_get_methods() {
        let not_found_req = Request::builder()
            .method(Method::GET)
            .uri("hachimi-widget://localhost/other.html")
            .body(Vec::new())
            .expect("build 404 request");
        assert_eq!(handle_request(not_found_req).status(), StatusCode::NOT_FOUND);

        let post_req = Request::builder()
            .method(Method::POST)
            .uri("hachimi-widget://localhost/widget-host.html")
            .body(Vec::new())
            .expect("build 405 request");
        assert_eq!(
            handle_request(post_req).status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }
}
