use regex::Regex;
fn main() { let r = Regex::new("a+").unwrap(); println!("{}", r.is_match("caat")); }
