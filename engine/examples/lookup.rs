use std::collections::HashMap;

fn main() {
    let mut ports = HashMap::new();
    assert_eq!(ports.insert("inp", 7), None);
    assert_eq!(ports.get("inp"), Some(&7));
    assert_eq!(ports.insert("inp", 8), Some(7));
    assert_eq!(ports.remove("inp"), Some(8));
    assert_eq!(ports.get("inp"), None);
}
