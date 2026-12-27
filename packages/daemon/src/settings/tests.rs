use super::*;
use std::{env, path::PathBuf};

fn load_custom(data: &Value) -> Option<Value> {
    let scratch = env::var_os("VOLT_SCRATCH_DIR").map_or_else(env::temp_dir, PathBuf::from);
    let agent = scratch.join(crate::proof::uuid().unwrap());
    fs::create_dir_all(agent.join("themes")).unwrap();
    fs::write(agent.join("themes/custom.json"), data.to_string()).unwrap();
    let result = theme(&agent, "custom");
    fs::remove_dir_all(agent).unwrap();
    result
}

fn required_colors() -> Value {
    let dark = wire::parse(include_str!("../themes/dark.json")).unwrap();
    let mut colors = dark.get("colors").unwrap().fields().unwrap().clone();
    for key in ["scrollbarThumb", "searchMatchBg", "searchMatchText"] {
        colors.remove(key);
    }
    for value in colors.values_mut() {
        *value = "".into();
    }
    Value::Object(colors)
}

#[test]
fn rejects_a_theme_with_only_the_fallback_sources() {
    let mut data = object! {"colors":object! {"text":"", "selectedBg":"#112233"}};
    assert!(load_custom(&data).is_none());
    data.set("name", "custom");
    assert!(load_custom(&data).is_none());
}

#[test]
fn requires_a_string_name_and_checks_optional_sections() {
    let mut data = object! {"colors":required_colors()};
    assert!(load_custom(&data).is_none());
    data.set("name", "custom");
    assert!(load_custom(&data).is_some());
    for (field, invalid) in [
        ("name", Value::Bool(false)),
        ("$schema", Value::Null),
        ("vars", Value::Array(vec![])),
        ("vars", object! {"unused":256}),
        ("vars", object! {"unused":false}),
        ("export", Value::Null),
        ("export", object! {"pageBg":-1}),
        ("export", object! {"cardBg":false}),
        ("export", object! {"infoBg":Value::Null}),
    ] {
        let mut bad = data.clone();
        bad.set(field, invalid);
        assert!(
            load_custom(&bad).is_none(),
            "accepted {field}: {}",
            bad.get(field).unwrap()
        );
    }
}

#[test]
fn requires_each_color_even_when_extra_tokens_are_present() {
    let colors = required_colors();
    let fields = colors.fields().unwrap();
    assert_eq!(fields.len(), 54);
    for key in fields.keys() {
        let mut incomplete = fields.clone();
        incomplete.remove(key);
        incomplete.insert("extra".into(), "#112233".into());
        let data = object! {"name":"custom", "colors":Value::Object(incomplete)};
        assert!(load_custom(&data).is_none(), "accepted missing {key}");
    }
}

#[test]
fn resolves_shared_references_defaults_and_optional_overrides() {
    let mut colors = required_colors();
    colors.set("accent", "primary");
    colors.set("selectedBg", "primary");
    colors.set("text", "default");
    colors.set("extra", "secondary");
    let vars = object! {"primary":"blue", "blue":24, "secondary":"#aBcD12", "default":"", "unused":"unknown"};
    let mut data = object! {"name":"Display name", "colors":colors.clone(), "vars":vars, "export":object! {"cardBg":"primary"}};
    let tokens = load_custom(&data).unwrap();
    for key in ["accent", "selectedBg", "scrollbarThumb", "searchMatchBg"] {
        assert_eq!(tokens.string(key), Some("#005f87"), "{key}");
    }
    assert_eq!(tokens.string("extra"), Some("#aBcD12"));
    assert_eq!(tokens.string("searchMatchText"), Some("#e5e5e7"));
    colors.set("searchMatchText", "secondary");
    colors.set("scrollbarThumb", 0);
    colors.set("searchMatchBg", 255);
    data.set("colors", colors);
    let tokens = load_custom(&data).unwrap();
    assert_eq!(tokens.string("searchMatchText"), Some("#aBcD12"));
    assert_eq!(tokens.string("scrollbarThumb"), Some("#000000"));
    assert_eq!(tokens.string("searchMatchBg"), Some("#eeeeee"));
}

#[test]
fn accepts_long_acyclic_chains_but_not_cycles_or_missing_references() {
    let mut colors = required_colors();
    colors.set("accent", "v0");
    let mut data = object! {"name":"custom", "colors":colors};
    let mut vars = object! {};
    for i in 0..80 {
        vars.set(&format!("v{i}"), format!("v{}", i + 1));
    }
    data.set("vars", vars.clone());
    assert!(load_custom(&data).is_none());
    vars.set("v80", "v79");
    data.set("vars", vars.clone());
    assert!(load_custom(&data).is_none());
    vars.set("v80", "#123456");
    data.set("vars", vars);
    assert_eq!(
        load_custom(&data).unwrap().string("accent"),
        Some("#123456")
    );
}

#[test]
fn palette_indices_must_be_integers_even_with_json_decimal_notation() {
    for raw in ["null", "-1", "256", "24.5", "\"#xyzxyz\""] {
        let mut colors = required_colors();
        colors.set("searchMatchText", wire::parse(raw).unwrap());
        let data = object! {"name":"custom", "colors":colors};
        assert!(load_custom(&data).is_none(), "accepted {raw}");
    }
    let mut colors = required_colors();
    colors.set("accent", wire::parse("24.0").unwrap());
    colors.set("text", "index");
    let data = object! {"name":"custom", "colors":colors, "vars":object! {"index":wire::parse("2.4e1").unwrap()}};
    let tokens = load_custom(&data).unwrap();
    assert_eq!(tokens.string("accent"), Some("#005f87"));
    assert_eq!(tokens.string("text"), Some("#005f87"));
}
