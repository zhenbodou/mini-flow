use engine::Config;

fn main() -> anyhow::Result<()> {
    let text = include_str!("../../flows/basic.toml");
    let mut built = engine::Builder::new().template(text).build()?;
    assert!(built.input("in").is_some());
    assert!(built.input("in").is_none());
    assert!(built.output("out").is_some());
    println!("端口正确，图已建好");
    let config: Config = toml::from_str(text)?;
    for graph in config.graphs {
        for node in graph.nodes {
            println!(
                "{} / {} = {} × {}",
                graph.name,
                node.name,
                node.ty,
                node.cloned.unwrap_or(1)
            );
        }
    }
    Ok(())
}
